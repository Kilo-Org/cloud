import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import {
  closePinnedDescriptor,
  loadLibc,
  lstatPinnedChildAt,
  openPinnedFileAtResult,
  readlinkPinnedAt,
} from '../control-plane/sandbox-files.js';
import {
  MAX_WORKTREE_CHANGES_BYTES,
  MAX_WORKTREE_CHANGES_FILES,
  MAX_WORKTREE_CONTENT_BYTES,
  MAX_WORKTREE_CONTENT_LINES,
  MAX_WORKTREE_FILE_BYTES,
  MAX_WORKTREE_PATCH_LINES,
  MAX_WORKTREE_SNAPSHOT_BYTES,
  WORKTREE_FILE_SCHEMA_VERSION,
  sessionGitSnapshotResultSchema,
  sessionGitSummaryPayloadSchema,
  sessionGitSummaryResultSchema,
  worktreeChangesFileSchema,
  worktreeFileIdentity,
  worktreeRecoverySchema,
  type SessionGitSnapshotPayload,
  type SessionGitSnapshotResult,
  type SessionGitSummaryPayload,
  type SessionGitSummaryResult,
  type WorktreeChangesFile,
  type WorktreeFileRecord,
  type WorktreeRecovery,
} from '../../../src/shared/worktree-changes-wire.js';
import {
  WORKLOAD_HARDENED_GIT_CONFIG_ARGS,
  createWorkloadSpawn,
  grantWorkloadReadAccess,
  separatesFromWrapper,
  type WorkloadIdentity,
} from '../control-plane/workload-identity.js';
import { git, withTimeoutAndAbort } from '../utils.js';
import {
  WorktreeFileCaptureError,
  canonicalWorktreeFileState,
  decodeWorktreeUtf8,
  fileOmissionReason,
  inspectWorktreeFile,
  isBinary,
  lineCount,
  openPinnedDirectoryPath,
  openVerifiedParents,
  pinnedFileHandle,
  readWorktreeFile,
  sameFile,
  verifyWorktreeFile,
  withStableWorktreeFile,
  type FileOmissionReason,
  type WorktreeFileState,
} from './worktree-file-capture.js';

const CAPTURE_TIMEOUT_MS = 20_000;
const FINAL_CHECK_RESERVE_MS = 2_000;
const FILE_COMMAND_TIMEOUT_MS = 2_000;
const MAX_RAW_OUTPUT_BYTES = 512 * 1024;
const MAX_UNTRACKED_FILE_BYTES = 1_000_000;
const MAX_UNTRACKED_READ_BYTES = 16 * 1024 * 1024;
const BINARY_SAMPLE_BYTES = 8192;
const SUMMARY_BYTES = MAX_WORKTREE_CHANGES_BYTES - 1024;
const CAPTURE_FAILED = 'Worktree capture failed';
const DEFAULT_BASE_REF = 'refs/remotes/origin/HEAD';
const REUSABLE_DISPLAY_OMISSIONS = new Set<FileOmissionReason>([
  'binary',
  'unsupported',
  'invalid_utf8',
  'too_large',
  'line_limit',
]);
const PATCH_FIELD_PREFIX_BYTES = Buffer.byteLength(',"patch":');
const AVAILABLE_DIFF_PREFIX_BYTES = Buffer.byteLength('{"status":"available"');
const MIN_RECOVERY_PATCH_BYTES = PATCH_FIELD_PREFIX_BYTES + 2;
const MAX_BLOB_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_BLOB_CACHE_ENTRIES = 2_048;
const MAX_BLOB_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_RETAINED_CONTENT_BYTES = 8 * 1024 * 1024;
const RAW_HEADER =
  /^:([0-7]{6}) ([0-7]{6}) (?:[0-9a-f]{40}|[0-9a-f]{64}) (?:[0-9a-f]{40}|[0-9a-f]{64}) ([AMDTU])$/;

function nulRecords(output: string): string[] {
  if (output === '') return [];
  if (!output.endsWith('\0')) throw new Error(CAPTURE_FAILED);
  return output.slice(0, -1).split('\0');
}

function parsePath(value: string | undefined): string {
  const parsed = worktreeChangesFileSchema.shape.path.safeParse(value);
  if (!parsed.success) throw new Error(CAPTURE_FAILED);
  return parsed.data;
}

function parseCount(value: string): number {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new Error(CAPTURE_FAILED);
  const count = Number(value);
  if (!Number.isSafeInteger(count)) throw new Error(CAPTURE_FAILED);
  return count;
}

type FileModes = { before: string; after: string };
type CapturedUntrackedFile = { bytes: Buffer; state: WorktreeFileState };
type ContentInput = {
  state?: WorktreeFileState;
  bytes?: Buffer;
  verifiedBytes?: boolean;
  retainedBytes?: boolean;
};
type SnapshotGit = (
  args: string[],
  options?: {
    cwd?: string;
    stdin?: string | Buffer;
    stdinFd?: number;
    maxOutputBytes?: number;
    allowDifferences?: boolean;
    rawInput?: boolean;
  }
) => Promise<Buffer>;

export function parseWorktreeDiff(
  output: string,
  modes?: Map<string, FileModes>
): WorktreeChangesFile[] {
  const records = nulRecords(output);
  const statuses = new Map<string, WorktreeChangesFile['status']>();
  const possiblyUnchanged = new Set<string>();
  let index = 0;
  while (records[index]?.startsWith(':')) {
    const header = RAW_HEADER.exec(records[index]);
    if (!header || header[3] === 'U') throw new Error(CAPTURE_FAILED);
    const path = parsePath(records[index + 1]);
    if (statuses.has(path)) throw new Error(CAPTURE_FAILED);
    modes?.set(path, { before: header[1], after: header[2] });
    statuses.set(path, header[3] === 'A' ? 'added' : header[3] === 'D' ? 'deleted' : 'modified');
    if (header[3] === 'M' && header[1] === header[2]) possiblyUnchanged.add(path);
    index += 2;
  }

  const files = new Map<string, WorktreeChangesFile>();
  for (; index < records.length; index += 1) {
    const record = records[index];
    const firstTab = record.indexOf('\t');
    const secondTab = record.indexOf('\t', firstTab + 1);
    if (firstTab <= 0 || secondTab <= firstTab + 1) throw new Error(CAPTURE_FAILED);
    const path = parsePath(record.slice(secondTab + 1));
    const status = statuses.get(path);
    if (!status || files.has(path)) throw new Error(CAPTURE_FAILED);
    const added = record.slice(0, firstTab);
    const deleted = record.slice(firstTab + 1, secondTab);
    const binary = added === '-' && deleted === '-';
    files.set(path, {
      path,
      status,
      additions: binary ? 0 : parseCount(added),
      deletions: binary ? 0 : parseCount(deleted),
      tracked: true,
      binary,
      countsComplete: !binary,
    });
  }
  const result: WorktreeChangesFile[] = [];
  for (const path of statuses.keys()) {
    const file = files.get(path);
    if (file) result.push(file);
    else if (!possiblyUnchanged.has(path)) throw new Error(CAPTURE_FAILED);
  }
  return result;
}

function currentChildMatches(
  parents: WorktreeFileState['parents'],
  name: string,
  expected: Stats
): boolean {
  let fresh: number;
  try {
    fresh = openVerifiedParents(parents);
  } catch {
    return false;
  }
  try {
    const result = lstatPinnedChildAt(fresh, name);
    return result.ok && sameFile(expected, result.stat);
  } finally {
    closePinnedDescriptor(fresh);
  }
}

async function readUntracked(
  directory: string,
  path: string,
  budget: { remaining: number },
  reservedSampleBytes: number,
  checkDeadline: () => number,
  captured?: Map<string, CapturedUntrackedFile>
): Promise<WorktreeChangesFile> {
  checkDeadline();
  if (loadLibc() === null) throw new WorktreeFileCaptureError('capture_failed');
  const relativeParent = dirname(path);
  const parentInput = relativeParent === '.' ? '' : relativeParent;
  const pinned = openPinnedDirectoryPath(directory, parentInput, 'inconsistent');
  const parentFd = pinned.fd;
  try {
    const name = basename(path);
    if (
      name.length === 0 ||
      name === '.' ||
      name === '..' ||
      name.includes('/') ||
      name.includes('\0')
    ) {
      throw new WorktreeFileCaptureError('unsupported');
    }
    const beforeResult = lstatPinnedChildAt(parentFd, name);
    if (!beforeResult.ok) {
      if (beforeResult.code === null) throw new WorktreeFileCaptureError('capture_failed');
      if (beforeResult.code === 'ENOENT') throw new Error(CAPTURE_FAILED);
      if (beforeResult.code === 'ELOOP') throw new WorktreeFileCaptureError('unsupported');
      throw new WorktreeFileCaptureError('capture_failed');
    }
    const before = beforeResult.stat;
    const file: WorktreeChangesFile = {
      path,
      status: 'added',
      additions: 0,
      deletions: 0,
      tracked: false,
      binary: false,
      countsComplete: false,
    };

    if (before.isSymbolicLink()) {
      const linkResult = readlinkPinnedAt(parentFd, name);
      if (!linkResult.ok) {
        if (linkResult.code === null) throw new WorktreeFileCaptureError('capture_failed');
        throw new Error(CAPTURE_FAILED);
      }
      const target = linkResult.target;
      budget.remaining -= target.length;
      if (budget.remaining < 0 || !currentChildMatches(pinned.parents, name, before)) {
        throw new Error(CAPTURE_FAILED);
      }
      checkDeadline();
      return { ...file, additions: lineCount(target), countsComplete: true };
    }
    if (!before.isFile()) throw new WorktreeFileCaptureError('unsupported');
    const state = captured
      ? canonicalWorktreeFileState(join(directory, path), pinned.parents, before)
      : undefined;
    const opened = openPinnedFileAtResult(parentFd, name);
    if (!opened.ok) {
      if (opened.code === null) throw new WorktreeFileCaptureError('capture_failed');
      if (opened.code === 'ELOOP' || opened.code === 'ENOTDIR') {
        throw new WorktreeFileCaptureError('unsupported');
      }
      throw new WorktreeFileCaptureError('capture_failed');
    }
    const handle = pinnedFileHandle(opened.fd);
    try {
      if (!sameFile(before, await handle.stat())) throw new Error(CAPTURE_FAILED);
      const sampleBytes = Math.min(before.size, BINARY_SAMPLE_BYTES);
      const complete =
        before.size <= MAX_UNTRACKED_FILE_BYTES &&
        before.size <= budget.remaining - reservedSampleBytes;
      const bytes = Buffer.alloc(complete ? before.size : sampleBytes);

      async function readUntil(start: number, end: number): Promise<void> {
        let offset = start;
        while (offset < end) {
          checkDeadline();
          if (end - offset > budget.remaining) throw new Error(CAPTURE_FAILED);
          const { bytesRead } = await handle.read(bytes, offset, end - offset, offset);
          if (bytesRead === 0) throw new Error(CAPTURE_FAILED);
          budget.remaining -= bytesRead;
          offset += bytesRead;
        }
      }

      await readUntil(0, sampleBytes);
      file.binary = isBinary(bytes.subarray(0, sampleBytes));
      if (!file.binary && complete) {
        await readUntil(sampleBytes, bytes.length);
        file.additions = lineCount(bytes);
        file.countsComplete = true;
      }
      if (
        !sameFile(before, await handle.stat()) ||
        !currentChildMatches(pinned.parents, name, before)
      ) {
        throw new Error(CAPTURE_FAILED);
      }
      if (state && complete && !file.binary && bytes.length <= MAX_WORKTREE_FILE_BYTES) {
        captured?.set(path, { bytes, state });
      }
      checkDeadline();
      return file;
    } finally {
      await handle.close().catch(() => undefined);
    }
  } finally {
    closePinnedDescriptor(parentFd);
  }
}

export type WorktreeCaptureGitEnvironment = {
  /** The prepared per-worktree environment (HOME + credential helper + profile). */
  env?: NodeJS.ProcessEnv;
  /** Managed host arguments, e.g. GitHub proactive auth for lazy fetches. */
  configArgs?: readonly string[];
  /** Unprivileged workload identity to drop privileges to when invoking git. */
  workload?: WorkloadIdentity;
};

export async function collectWorktreeChanges(
  directory: string,
  request: SessionGitSummaryPayload,
  runGit: typeof git = git,
  signal?: AbortSignal,
  gitEnvironment?: WorktreeCaptureGitEnvironment
): Promise<SessionGitSummaryResult> {
  return (await collectWorktree(directory, request, runGit, false, signal, gitEnvironment)).summary;
}

export async function collectWorktreeSnapshot(
  directory: string,
  request: SessionGitSnapshotPayload,
  runGit: typeof git = git,
  signal?: AbortSignal,
  gitEnvironment?: WorktreeCaptureGitEnvironment
): Promise<SessionGitSnapshotResult> {
  return collectWorktree(directory, request, runGit, true, signal, gitEnvironment);
}

async function collectWorktree(
  directory: string,
  request: SessionGitSummaryPayload,
  runGit: typeof git,
  includeFiles: boolean,
  signal?: AbortSignal,
  gitEnvironment?: WorktreeCaptureGitEnvironment
): Promise<SessionGitSnapshotResult> {
  const controller = new AbortController();
  const captureSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const deadline = Date.now() + CAPTURE_TIMEOUT_MS;
  let temporaryDirectory: string | undefined;

  function remainingTime(): number {
    const remaining = deadline - Date.now();
    if (captureSignal.aborted || remaining <= 0) throw new Error(CAPTURE_FAILED);
    return remaining;
  }

  function remainingFileTime(): number {
    const remaining = deadline - Date.now() - FINAL_CHECK_RESERVE_MS;
    if (captureSignal.aborted || remaining <= 0) {
      throw new WorktreeFileCaptureError('budget_exhausted');
    }
    return remaining;
  }

  async function capture(): Promise<SessionGitSnapshotResult> {
    remainingTime();
    const payload = sessionGitSummaryPayloadSchema.parse(request);
    const root = await realpath(directory);
    const workload =
      gitEnvironment?.workload !== undefined && separatesFromWrapper(gitEnvironment.workload)
        ? gitEnvironment.workload
        : undefined;
    const workloadSpawn = workload === undefined ? undefined : createWorkloadSpawn(workload);
    const preparedEnvironment = gitEnvironment?.env;
    const captureEnvironment: NodeJS.ProcessEnv = {
      ...(preparedEnvironment ?? {}),
      ...(preparedEnvironment?.HOME === undefined && workload !== undefined
        ? { HOME: workload.home }
        : {}),
      PATH: preparedEnvironment?.PATH ?? process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_LITERAL_PATHSPECS: '1',
      GIT_SSH: undefined,
      GIT_SSH_COMMAND: undefined,
    };
    // A blobless clone may lazily fetch a missing object during a diff; that
    // request must use the prepared credential environment, so lazy fetching is
    // only disabled for the bare environment used by unit tests.
    if (preparedEnvironment === undefined) captureEnvironment.GIT_NO_LAZY_FETCH = '1';
    else delete captureEnvironment.GIT_NO_LAZY_FETCH;
    async function execute(
      args: string[],
      options: {
        cwd?: string;
        stdin?: string | Buffer;
        stdinFd?: number;
        maxOutputBytes?: number;
        allowDifferences?: boolean;
        rawInput?: boolean;
        file?: boolean;
      } = {}
    ) {
      const result = await runGit(
        [
          '--no-pager',
          '--no-optional-locks',
          '-c',
          'color.ui=false',
          '-c',
          'core.quotepath=false',
          ...WORKLOAD_HARDENED_GIT_CONFIG_ARGS,
          '-c',
          'diff.autoRefreshIndex=false',
          '-c',
          'diff.suppressBlankEmpty=false',
          ...(workload === undefined ? [] : ['-c', 'safe.directory=*']),
          ...(gitEnvironment?.configArgs ?? []),
          ...(options.rawInput
            ? ['-c', 'core.autocrlf=false', '-c', 'core.attributesFile=/dev/null']
            : []),
          ...args,
        ],
        {
          cwd: options.cwd ?? root,
          stdin: options.stdin,
          stdinFd: options.stdinFd,
          ...(workloadSpawn === undefined ? {} : { spawn: workloadSpawn }),
          inheritEnv: false,
          env: {
            ...captureEnvironment,
            GIT_GLOB_PATHSPECS: undefined,
            GIT_NOGLOB_PATHSPECS: undefined,
            GIT_ICASE_PATHSPECS: undefined,
            ...(options.rawInput ? { GIT_ATTR_NOSYSTEM: '1', GIT_ATTR_SOURCE: undefined } : {}),
          },
          timeoutMs: options.file
            ? Math.min(remainingFileTime(), FILE_COMMAND_TIMEOUT_MS)
            : remainingTime(),
          terminationGraceMs: 250,
          maxOutputBytes: options.maxOutputBytes ?? MAX_RAW_OUTPUT_BYTES,
          rawOutput: includeFiles,
          signal: captureSignal,
        }
      );
      if (options.file) remainingFileTime();
      else remainingTime();
      if (result.stdoutTruncated) throw new WorktreeFileCaptureError('too_large');
      if (
        (result.exitCode !== 0 && !(options.allowDifferences && result.exitCode === 1)) ||
        result.terminationReason !== undefined ||
        result.stderrTruncated
      ) {
        throw new Error(CAPTURE_FAILED);
      }
      return result;
    }

    async function command(args: string[]): Promise<string> {
      const result = await execute(args);
      if (!includeFiles) return result.stdout;
      if (!result.stdoutBytes) throw new Error(CAPTURE_FAILED);
      return decodeWorktreeUtf8(result.stdoutBytes);
    }

    const snapshotGit: SnapshotGit = async (args, options) => {
      const result = await execute(args, { ...options, file: true });
      if (!result.stdoutBytes) throw new Error(CAPTURE_FAILED);
      return result.stdoutBytes;
    };

    async function resolveCommit(ref: string): Promise<string> {
      const output = await command([
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${ref}^{commit}`,
      ]);
      const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/.test(output)
        ? output.slice(0, -1)
        : undefined;
      if (!commit) throw new Error(CAPTURE_FAILED);
      return commit;
    }

    async function resolveDefaultBase(): Promise<string> {
      const output = await command(['symbolic-ref', '--quiet', DEFAULT_BASE_REF]);
      if (!output.endsWith('\n') || output.slice(0, -1).includes('\n')) {
        throw new Error(CAPTURE_FAILED);
      }
      const base = output.slice(0, -1);
      if (!base.startsWith('refs/remotes/origin/')) throw new Error(CAPTURE_FAILED);
      return base;
    }

    const [prefix, head, baseRef] = await Promise.all([
      command(['rev-parse', '--show-prefix']),
      resolveCommit('HEAD'),
      payload.baseRef !== undefined ? Promise.resolve(payload.baseRef) : resolveDefaultBase(),
    ]);
    if (prefix !== '\n') throw new Error(CAPTURE_FAILED);
    const objectFormat: GitObjectFormat = head.length === 64 ? 'sha256' : 'sha1';
    const [, base] = await Promise.all([
      command(['check-ref-format', '--allow-onelevel', baseRef]),
      resolveCommit(baseRef),
    ]);
    let mergeBase = head;
    if (head !== base) {
      const mergeBaseOutput = await command(['merge-base', head, base]);
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/.test(mergeBaseOutput)) {
        throw new Error(CAPTURE_FAILED);
      }
      mergeBase = mergeBaseOutput.slice(0, -1);
    }
    const modes = new Map<string, FileModes>();
    async function trackedChanges(
      scope: WorktreeChangesFile['scope'],
      refs: string[]
    ): Promise<WorktreeChangesFile[]> {
      const scopedModes = new Map<string, FileModes>();
      const files = parseWorktreeDiff(
        await command([
          'diff',
          '--raw',
          '--numstat',
          '--no-renames',
          '--no-ext-diff',
          '--no-textconv',
          '--no-color',
          '--ignore-submodules=none',
          '--abbrev=64',
          '-z',
          ...refs,
          '--',
        ]),
        scopedModes
      ).map(file => (scope === undefined ? file : { ...file, scope }));
      for (const file of files) {
        const mode = scopedModes.get(file.path);
        if (mode) modes.set(worktreeFileIdentity(file), mode);
      }
      return files;
    }
    const [uncommitted, committed, combinedDiff, untrackedOutput] = await Promise.all([
      trackedChanges('uncommitted', [head]),
      head === mergeBase
        ? Promise.resolve<WorktreeChangesFile[]>([])
        : trackedChanges('against-base-branch', [mergeBase, head]),
      includeFiles && head !== mergeBase
        ? trackedChanges(undefined, [mergeBase])
        : Promise.resolve<WorktreeChangesFile[]>([]),
      command(['ls-files', '--others', '--exclude-standard', '-z']),
    ]);
    let combined: WorktreeChangesFile[] = combinedDiff;
    if (includeFiles && head === mergeBase) {
      combined = uncommitted.map(file => {
        const mode = modes.get(worktreeFileIdentity(file));
        if (mode) modes.set(file.path, { ...mode });
        const combinedFile = { ...file };
        delete combinedFile.scope;
        return combinedFile;
      });
    }
    const tracked = [...uncommitted, ...committed];
    const untrackedPaths = nulRecords(untrackedOutput).map(parsePath);
    if (new Set(untrackedPaths).size !== untrackedPaths.length) throw new Error(CAPTURE_FAILED);
    const trackedPaths = new Set(uncommitted.map(file => file.path));
    const untracked = untrackedPaths.filter(
      path => path !== '.kilo-bootstrap-complete' && !trackedPaths.has(path)
    );
    const untrackedSet = new Set(untracked);
    for (const file of combined) {
      if (file.status === 'deleted' && untrackedSet.has(file.path)) {
        file.status = 'modified';
        file.tracked = false;
        file.countsComplete = false;
      }
    }

    const result: SessionGitSummaryResult = {
      revision: payload.revision,
      comparison: { baseRef, mergeBase, head },
      files: [],
      truncated: false,
    };
    let bytes = Buffer.byteLength(JSON.stringify(result));
    function append(file: WorktreeChangesFile): boolean {
      const addedBytes =
        Buffer.byteLength(JSON.stringify(file)) + (result.files.length > 0 ? 1 : 0);
      if (result.files.length >= MAX_WORKTREE_CHANGES_FILES || bytes + addedBytes > SUMMARY_BYTES) {
        result.truncated = true;
        return false;
      }
      result.files.push(file);
      bytes += addedBytes;
      return true;
    }

    for (const file of tracked) {
      if (!append(file)) break;
    }
    if (includeFiles) {
      temporaryDirectory = await mkdtemp(join(tmpdir(), 'worktree-patch-'));
      if (workload !== undefined) await grantWorkloadReadAccess(workload, temporaryDirectory);
    }
    const budget = { remaining: MAX_UNTRACKED_READ_BYTES };
    const capturedUntracked = new Map<string, CapturedUntrackedFile>();
    const failedFiles = new Map<string, FileOmissionReason>();
    const combinedPaths = new Set(combined.map(file => file.path));
    const recoveryUntracked: WorktreeChangesFile[] = [];
    const recoverySlots = Math.max(0, MAX_WORKTREE_CHANGES_FILES - combined.length);
    if (!result.truncated || includeFiles) {
      for (let index = 0; index < untracked.length; index += 1) {
        if (result.files.length >= MAX_WORKTREE_CHANGES_FILES) {
          result.truncated = true;
        }
        if (result.truncated && (!includeFiles || recoveryUntracked.length >= recoverySlots)) break;
        const remainingFiles = Math.min(
          untracked.length - index - 1,
          Math.max(
            MAX_WORKTREE_CHANGES_FILES - result.files.length - 1,
            includeFiles ? recoverySlots - recoveryUntracked.length - 1 : 0
          )
        );
        const path = untracked[index];
        let file: WorktreeChangesFile;
        try {
          file = await readUntracked(
            root,
            path,
            budget,
            remainingFiles * BINARY_SAMPLE_BYTES,
            includeFiles ? remainingFileTime : remainingTime,
            includeFiles ? capturedUntracked : undefined
          );
        } catch (error) {
          if (!includeFiles) throw error;
          failedFiles.set(path, fileOmissionReason(error));
          file = {
            path,
            status: 'added',
            additions: 0,
            deletions: 0,
            tracked: false,
            binary: false,
            countsComplete: false,
          };
        }
        if (
          includeFiles &&
          recoveryUntracked.length < recoverySlots &&
          !combinedPaths.has(file.path)
        ) {
          recoveryUntracked.push(file);
        }
        if (!result.truncated && !append({ ...file, scope: 'uncommitted' }) && !includeFiles) break;
      }
    }

    const summary = sessionGitSummaryResultSchema.parse(result);
    let recoverySummary: SessionGitSummaryResult | undefined;
    if (temporaryDirectory) {
      const candidates = [...combined, ...recoveryUntracked];
      recoverySummary = { ...summary, files: [], truncated: false };
      let recoverySummaryBytes = encodedBytes(recoverySummary);
      for (const file of candidates) {
        const extra = encodedBytes(file) + (recoverySummary.files.length > 0 ? 1 : 0);
        if (
          recoverySummary.files.length >= MAX_WORKTREE_CHANGES_FILES ||
          recoverySummaryBytes + extra > SUMMARY_BYTES
        ) {
          recoverySummary.truncated = true;
          break;
        }
        recoverySummary.files.push(file);
        recoverySummaryBytes += extra;
      }
    }
    const generatedFiles = new Map<string, WorktreeChangesFile>();
    for (const file of [...summary.files, ...(recoverySummary?.files ?? [])]) {
      generatedFiles.set(file.path, file);
    }
    const generated = temporaryDirectory
      ? await generatedPaths([...generatedFiles.values()], snapshotGit)
      : new Set<string>();
    const recordPatchCosts = new WeakMap<WorktreeFileRecord, number>();
    const files = temporaryDirectory
      ? await collectSnapshotFiles({
          root,
          temporaryDirectory,
          summary,
          generated,
          modes,
          capturedUntracked: new Map(capturedUntracked),
          failedFiles,
          runGit: snapshotGit,
          remainingTime: remainingFileTime,
          deadline,
          reservedBytes: MAX_WORKTREE_CHANGES_BYTES + Buffer.byteLength(',"recovery":'),
          objectFormat,
          workload,
          patchCosts: recordPatchCosts,
        })
      : [];
    let recovery: WorktreeRecovery | undefined;
    if (recoverySummary && temporaryDirectory) {
      const displayByPath = new Map<
        string,
        { file: WorktreeChangesFile; record: WorktreeFileRecord }
      >();
      const ambiguousDisplayPaths = new Set<string>();
      for (const [index, file] of summary.files.entries()) {
        const record = files[index];
        if (displayByPath.has(file.path)) {
          ambiguousDisplayPaths.add(file.path);
          continue;
        }
        if (record) displayByPath.set(file.path, { file, record });
      }
      const recoveryFiles: WorktreeRecovery['files'] = recoverySummary.files.map(file => ({
        path: file.path,
        status: file.status,
      }));
      const recoveryRecords: (WorktreeFileRecord | undefined)[] = Array.from(
        { length: recoverySummary.files.length },
        () => undefined
      );
      const collectionFiles: WorktreeChangesFile[] = [];
      const collectionIndices: number[] = [];
      for (const [index, file] of recoverySummary.files.entries()) {
        const display =
          summary.truncated || ambiguousDisplayPaths.has(file.path)
            ? undefined
            : displayByPath.get(file.path);
        if (
          display &&
          display.file.status === file.status &&
          (display.record.diff.status === 'available' ||
            (display.record.diff.status === 'omitted' &&
              REUSABLE_DISPLAY_OMISSIONS.has(display.record.diff.reason)))
        ) {
          recoveryRecords[index] = display.record;
        } else {
          collectionFiles.push(file);
          collectionIndices.push(index);
        }
      }
      const recoveryPatchCost = (record: WorktreeFileRecord): number => {
        let cost = recordPatchCosts.get(record);
        if (cost === undefined) {
          if (record.diff.status !== 'available') throw new Error(CAPTURE_FAILED);
          cost = PATCH_FIELD_PREFIX_BYTES + encodedBytes(record.diff.patch);
          recordPatchCosts.set(record, cost);
        }
        return cost;
      };
      let recoveryBudgetBytes = MAX_WORKTREE_CHANGES_BYTES - encodedBytes({ files: recoveryFiles });
      for (const record of recoveryRecords) {
        if (!record) continue;
        if (record.diff.status !== 'available') continue;
        const cost = recoveryPatchCost(record);
        if (cost <= recoveryBudgetBytes) recoveryBudgetBytes -= cost;
      }
      if (collectionFiles.length > 0 && recoveryBudgetBytes >= MIN_RECOVERY_PATCH_BYTES) {
        const collected = await collectSnapshotFiles({
          root,
          temporaryDirectory,
          summary: { ...recoverySummary, files: collectionFiles },
          generated,
          modes,
          capturedUntracked: new Map(capturedUntracked),
          failedFiles,
          runGit: snapshotGit,
          remainingTime: remainingFileTime,
          deadline,
          captureContent: false,
          recoveryBudgetBytes,
          objectFormat,
          workload,
          patchCosts: recordPatchCosts,
        });
        for (const [index, record] of collected.entries()) {
          recoveryRecords[collectionIndices[index]] = record;
        }
      }
      let remaining = MAX_WORKTREE_CHANGES_BYTES - encodedBytes({ files: recoveryFiles });
      for (const [index, record] of recoveryRecords.entries()) {
        if (!record || record.diff.status !== 'available') continue;
        const file = recoveryFiles[index];
        const extra = recoveryPatchCost(record);
        if (extra <= remaining) {
          file.patch = record.diff.patch;
          remaining -= extra;
        }
      }
      recovery = worktreeRecoverySchema.parse({ files: recoveryFiles });
    }
    const [verifiedHead, verifiedBase, verifiedDefaultBase] = await Promise.all([
      resolveCommit('HEAD'),
      resolveCommit(baseRef),
      payload.baseRef === undefined
        ? resolveDefaultBase().then(resolved => resolved === baseRef)
        : Promise.resolve(true),
    ]);
    if (verifiedHead !== head || verifiedBase !== base || !verifiedDefaultBase) {
      throw new Error(CAPTURE_FAILED);
    }
    remainingTime();
    const snapshot = { summary, files, ...(recovery === undefined ? {} : { recovery }) };
    return includeFiles ? sessionGitSnapshotResultSchema.parse(snapshot) : snapshot;
  }

  try {
    return await withTimeoutAndAbort(
      capture().finally(async () => {
        if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
      }),
      {
        timeoutMs: CAPTURE_TIMEOUT_MS,
        timeoutMessage: CAPTURE_FAILED,
        signal: captureSignal,
        abortMessage: CAPTURE_FAILED,
      }
    );
  } finally {
    controller.abort();
  }
}

const PATCH_ARGUMENTS = [
  'diff',
  '--patch',
  '--unified=10',
  '--inter-hunk-context=0',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--no-renames',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--ignore-submodules=none',
];
const ALLOWED_FILE_MODES = ['000000', '100644', '100755'];

type GitObjectFormat = 'sha1' | 'sha256';
type BlobRequest = { ref: string; path: string; maxBytes: number };
type CachedBlobEntry = { error: unknown } | { oid?: string; size?: number; bytes?: Buffer };
type CachedBlob = CachedBlobEntry & { expiresAt: number };
type PendingBlob = { key: string; oid: string; size: number };
type BatchDiffEntry = {
  file: WorktreeChangesFile;
  mode: FileModes | undefined;
  patch: Buffer;
  outputBytes: number;
};
type TrackedPatchEntry = ({ ok: true } & BatchDiffEntry) | { ok: false; error: unknown };

function gitBlobHash(bytes: Buffer, objectFormat: GitObjectFormat): string {
  return createHash(objectFormat).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function gitFileMode(mode: number | undefined): string {
  return ((mode ?? 0o644) & 0o100) !== 0 ? '100755' : '100644';
}

function needsGitQuoting(path: string): boolean {
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code === 0x22 || code === 0x5c) return true;
  }
  return false;
}

function patchInMemory(
  path: string,
  bytes: Buffer,
  mode: number | undefined,
  deleted: boolean,
  objectFormat: GitObjectFormat
): Buffer {
  const modeText = gitFileMode(mode);
  const hash = gitBlobHash(bytes, objectFormat).slice(0, 7);
  const header = deleted
    ? `diff --git a/${path} b/${path}\ndeleted file mode ${modeText}\nindex ${hash}..0000000\n`
    : `diff --git a/${path} b/${path}\nnew file mode ${modeText}\nindex 0000000..${hash}\n`;
  if (bytes.length === 0) return Buffer.from(header);
  const pathTab = path.includes(' ') ? '\t' : '';
  const fileHeaders = deleted
    ? `--- a/${path}${pathTab}\n+++ /dev/null\n`
    : `--- /dev/null\n+++ b/${path}${pathTab}\n`;
  const lines = lineCount(bytes);
  if (lines > MAX_WORKTREE_PATCH_LINES) throw new WorktreeFileCaptureError('line_limit');
  const hunk = deleted
    ? `@@ -1${lines === 1 ? '' : `,${lines}`} +0,0 @@\n`
    : `@@ -0,0 +1${lines === 1 ? '' : `,${lines}`} @@\n`;
  const prefix = Buffer.from(deleted ? '-' : '+');
  const parts: Buffer[] = [Buffer.from(`${header}${fileHeaders}${hunk}`)];
  let offset = 0;
  while (offset < bytes.length) {
    const newline = bytes.indexOf(0x0a, offset);
    if (newline < 0) {
      parts.push(prefix, bytes.subarray(offset), Buffer.from('\n\\ No newline at end of file\n'));
      break;
    }
    parts.push(prefix, bytes.subarray(offset, newline + 1));
    offset = newline + 1;
  }
  return Buffer.concat(parts);
}

function chunkItems<T>(
  items: readonly T[],
  sizeOf: (item: T) => number,
  maxBytes: number,
  maxItems: number
): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = sizeOf(item);
    if (current.length > 0 && (current.length >= maxItems || bytes + size > maxBytes)) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function startsWithBytes(bytes: Buffer, offset: number, text: string): boolean {
  if (offset + text.length > bytes.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function splitPatchSegments(patch: Buffer): Buffer[] {
  if (patch.length === 0) return [];
  const segments: Buffer[] = [];
  let start = -1;
  let oldRemaining = 0;
  let newRemaining = 0;
  let offset = 0;
  while (offset < patch.length) {
    const newline = patch.indexOf(0x0a, offset);
    if (newline < 0) throw new Error(CAPTURE_FAILED);
    const lineEnd = newline;
    const first = patch[offset];
    if (oldRemaining > 0 || newRemaining > 0) {
      if (first === 0x20) {
        oldRemaining -= 1;
        newRemaining -= 1;
      } else if (first === 0x2d) {
        oldRemaining -= 1;
      } else if (first === 0x2b) {
        newRemaining -= 1;
      } else if (first !== 0x5c) {
        throw new Error(CAPTURE_FAILED);
      }
      if (oldRemaining < 0 || newRemaining < 0) throw new Error(CAPTURE_FAILED);
    } else if (startsWithBytes(patch, offset, '@@ ')) {
      const header = patch.subarray(offset, lineEnd).toString('utf8');
      const match = /^@@ -[0-9]+(?:,([0-9]+))? \+[0-9]+(?:,([0-9]+))? @@/.exec(header);
      if (!match) throw new Error(CAPTURE_FAILED);
      oldRemaining = match[1] === undefined ? 1 : parseCount(match[1]);
      newRemaining = match[2] === undefined ? 1 : parseCount(match[2]);
    } else if (startsWithBytes(patch, offset, 'diff --git ')) {
      if (start < 0) start = offset;
      else {
        segments.push(patch.subarray(start, offset));
        start = offset;
      }
    } else if (first === 0x5c) {
      // "\ No newline at end of file" marker
    } else if (start < 0) {
      throw new Error(CAPTURE_FAILED);
    }
    offset = newline + 1;
  }
  if (start < 0) throw new Error(CAPTURE_FAILED);
  segments.push(patch.subarray(start));
  return segments;
}

function parseBatchDiffOutput(output: Buffer): BatchDiffEntry[] {
  if (output.length === 0) return [];
  const separator = output.indexOf('\0\0');
  if (separator < 0) throw new Error(CAPTURE_FAILED);
  const prefix = decodeWorktreeUtf8(output.subarray(0, separator + 1));
  const modes = new Map<string, FileModes>();
  const files = parseWorktreeDiff(prefix, modes);
  const records = nulRecords(prefix);
  const recordBytes = new Map<string, number>();
  let index = 0;
  while (records[index]?.startsWith(':')) {
    const header = records[index];
    const path = parsePath(records[index + 1]);
    const size = Buffer.byteLength(header) + 1 + Buffer.byteLength(path) + 1;
    recordBytes.set(path, (recordBytes.get(path) ?? 0) + size);
    index += 2;
  }
  for (; index < records.length; index += 1) {
    const record = records[index];
    const firstTab = record.indexOf('\t');
    const secondTab = record.indexOf('\t', firstTab + 1);
    if (firstTab <= 0 || secondTab <= firstTab + 1) throw new Error(CAPTURE_FAILED);
    const path = parsePath(record.slice(secondTab + 1));
    const size = Buffer.byteLength(record) + 1;
    recordBytes.set(path, (recordBytes.get(path) ?? 0) + size);
  }
  const patches = splitPatchSegments(output.subarray(separator + 2));
  if (patches.length !== files.length) throw new Error(CAPTURE_FAILED);
  return files.map((file, fileIndex) => {
    const pathBytes = recordBytes.get(file.path);
    const patch = patches[fileIndex];
    if (pathBytes === undefined || patch === undefined) throw new Error(CAPTURE_FAILED);
    return { file, mode: modes.get(file.path), patch, outputBytes: pathBytes + 1 + patch.length };
  });
}

const COMMON_LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'composer.lock',
  'Gemfile.lock',
  'poetry.lock',
  'uv.lock',
  'Pipfile.lock',
  'go.sum',
]);

async function generatedPaths(files: WorktreeChangesFile[], runGit: SnapshotGit) {
  const generated = new Set(
    files.filter(file => COMMON_LOCKFILES.has(basename(file.path))).map(file => file.path)
  );
  let index = 0;
  while (index < files.length) {
    const paths: string[] = [];
    let bytes = 0;
    while (index < files.length && bytes < 32 * 1024) {
      const path = files[index++].path;
      paths.push(path);
      bytes += Buffer.byteLength(path) + 1;
    }
    try {
      const output = nulRecords(
        decodeWorktreeUtf8(await runGit(['check-attr', '-z', 'linguist-generated', '--', ...paths]))
      );
      if (output.length !== paths.length * 3) throw new Error(CAPTURE_FAILED);
      for (let offset = 0; offset < output.length; offset += 3) {
        const [path, attribute, value] = output.slice(offset, offset + 3);
        if (path !== paths[offset / 3] || attribute !== 'linguist-generated') {
          throw new Error(CAPTURE_FAILED);
        }
        if (value === 'set' || value === 'true') generated.add(path);
      }
    } catch {
      break;
    }
  }
  return generated;
}

function encodedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

export function omittedRecord(
  revision: number,
  file: Pick<WorktreeChangesFile, 'path' | 'scope'>,
  reason: FileOmissionReason
): WorktreeFileRecord {
  return {
    schemaVersion: WORKTREE_FILE_SCHEMA_VERSION,
    revision,
    path: file.path,
    scope: file.scope,
    diff: { status: 'omitted', reason },
    content: { status: 'unavailable', reason },
  };
}

async function collectSnapshotFiles({
  root,
  temporaryDirectory,
  summary,
  generated,
  modes,
  capturedUntracked,
  failedFiles,
  runGit,
  remainingTime,
  deadline,
  captureContent = true,
  reservedBytes = 0,
  recoveryBudgetBytes,
  objectFormat,
  workload,
  patchCosts,
}: {
  root: string;
  temporaryDirectory: string;
  summary: SessionGitSummaryResult;
  generated: Set<string>;
  modes: Map<string, FileModes>;
  capturedUntracked: Map<string, CapturedUntrackedFile>;
  failedFiles: Map<string, FileOmissionReason>;
  runGit: SnapshotGit;
  remainingTime: () => number;
  deadline: number;
  captureContent?: boolean;
  reservedBytes?: number;
  recoveryBudgetBytes?: number;
  objectFormat: GitObjectFormat;
  workload?: WorkloadIdentity;
  patchCosts?: WeakMap<WorktreeFileRecord, number>;
}): Promise<WorktreeFileRecord[]> {
  const records = summary.files.map(file =>
    omittedRecord(summary.revision, file, 'budget_exhausted')
  );
  let totalBytes = encodedBytes({ summary, files: records }) + reservedBytes;
  const recordBaseBytes = records.map(record => {
    let bytes = Buffer.byteLength(
      `{"schemaVersion":${record.schemaVersion},"revision":${record.revision},"path":${JSON.stringify(record.path)}`
    );
    if (record.scope !== undefined) {
      bytes += Buffer.byteLength(`,"scope":${JSON.stringify(record.scope)}`);
    }
    return bytes + Buffer.byteLength(',"diff":') + Buffer.byteLength(',"content":') + 1;
  });
  const recordDiffBytes = records.map(record => encodedBytes(record.diff));
  const recordContentBytes = records.map(record => encodedBytes(record.content));
  const recordBytes = records.map(
    (_, index) => recordBaseBytes[index] + recordDiffBytes[index] + recordContentBytes[index]
  );
  const recordPatchBytes = records.map(() => 0);
  const indices = new Map(records.map((record, index) => [worktreeFileIdentity(record), index]));
  const contentInputs = new Map<string, ContentInput>();
  let retainedContentBytes = 0;
  const blobCache = new Map<string, CachedBlob>();
  let blobCacheBytes = 0;
  const pendingBlobRequests: PendingBlob[] = [];
  const trackedPatchEntries = new Map<string, TrackedPatchEntry>();
  const fetchedTrackedGroups = new Set<string>();
  let remainingRecoveryPatchBytes = recoveryBudgetBytes;

  function patchCost(patch: string): number {
    return PATCH_FIELD_PREFIX_BYTES + encodedBytes(patch);
  }

  function releaseContentBytes(input: ContentInput): void {
    if (input.retainedBytes && input.bytes) retainedContentBytes -= input.bytes.length;
    input.bytes = undefined;
    input.verifiedBytes = false;
    input.retainedBytes = false;
  }

  function getCachedBlob(key: string): CachedBlob | undefined {
    const cached = blobCache.get(key);
    if (!cached) return undefined;
    if (Date.now() >= cached.expiresAt) {
      deleteCachedBlob(key);
      return undefined;
    }
    return cached;
  }

  function deleteCachedBlob(key: string): void {
    const cached = blobCache.get(key);
    if (!cached) return;
    if ('bytes' in cached && cached.bytes !== undefined) {
      blobCacheBytes -= cached.bytes.length;
    }
    blobCache.delete(key);
  }

  function releaseCachedBlobBytes(key: string): void {
    const cached = blobCache.get(key);
    if (!cached || !('bytes' in cached) || cached.bytes === undefined) return;
    blobCacheBytes -= cached.bytes.length;
    blobCache.set(key, {
      oid: cached.oid,
      size: cached.size ?? cached.bytes.length,
      expiresAt: cached.expiresAt,
    });
  }

  function setCachedBlob(key: string, entry: CachedBlobEntry): void {
    deleteCachedBlob(key);
    blobCache.set(
      key,
      'error' in entry
        ? { error: entry.error, expiresAt: deadline }
        : {
            oid: entry.oid,
            size: entry.size,
            bytes: entry.bytes,
            expiresAt: deadline,
          }
    );
    if ('bytes' in entry && entry.bytes !== undefined) {
      blobCacheBytes += entry.bytes.length;
      while (blobCacheBytes > MAX_BLOB_CACHE_BYTES) {
        let demoted = false;
        for (const oldKey of blobCache.keys()) {
          const old = blobCache.get(oldKey);
          if (old && 'bytes' in old && old.bytes !== undefined) {
            releaseCachedBlobBytes(oldKey);
            demoted = true;
            break;
          }
        }
        if (!demoted) break;
      }
    }
    while (blobCache.size > MAX_BLOB_CACHE_ENTRIES) {
      const oldest = blobCache.keys().next().value;
      if (oldest === undefined) break;
      deleteCachedBlob(oldest);
    }
  }

  function maxPatchOutputBytes(maxBytes: number): number {
    if (remainingRecoveryPatchBytes === undefined) return maxBytes;
    return Math.max(0, Math.min(maxBytes, remainingRecoveryPatchBytes - PATCH_FIELD_PREFIX_BYTES));
  }

  function trackedPatchOutputLimit(): number {
    return remainingRecoveryPatchBytes === undefined
      ? MAX_WORKTREE_FILE_BYTES + 64 * 1024
      : Math.max(0, remainingRecoveryPatchBytes - PATCH_FIELD_PREFIX_BYTES + 64 * 1024);
  }

  function trackedPatchKey(committed: boolean, beforeRef: string, path: string): string {
    return `${beforeRef}\0${committed ? '1' : '0'}\0${path}`;
  }

  function basicPatchEligible(file: WorktreeChangesFile): boolean {
    const committed = file.scope === 'against-base-branch';
    if (!committed && failedFiles.get(file.path)) return false;
    if (file.binary) return false;
    if (file.tracked) {
      const mode = modes.get(worktreeFileIdentity(file));
      if (
        !mode ||
        !ALLOWED_FILE_MODES.includes(mode.before) ||
        !ALLOWED_FILE_MODES.includes(mode.after)
      ) {
        return false;
      }
    }
    return true;
  }

  function requestsTrackedPatch(file: WorktreeChangesFile): boolean {
    const committed = file.scope === 'against-base-branch';
    return file.tracked && (committed || file.status !== 'deleted') && basicPatchEligible(file);
  }

  function replace(record: WorktreeFileRecord): FileOmissionReason | undefined {
    const index = indices.get(worktreeFileIdentity(record));
    if (index === undefined) throw new Error(CAPTURE_FAILED);
    const previous = records[index];
    let nextDiffBytes = recordDiffBytes[index];
    let nextPatchBytes = recordPatchBytes[index];
    if (record.diff.status === 'available') {
      if (previous.diff.status !== 'available' || previous.diff.patch !== record.diff.patch) {
        nextPatchBytes = patchCost(record.diff.patch);
        nextDiffBytes = AVAILABLE_DIFF_PREFIX_BYTES + nextPatchBytes + 1;
      }
    } else if (previous.diff.status !== 'omitted' || previous.diff.reason !== record.diff.reason) {
      nextDiffBytes = encodedBytes(record.diff);
      nextPatchBytes = 0;
    }
    const nextContentBytes =
      previous.content === record.content
        ? recordContentBytes[index]
        : encodedBytes(record.content);
    const bytes = recordBaseBytes[index] + nextDiffBytes + nextContentBytes;
    if (bytes > MAX_WORKTREE_FILE_BYTES) return 'too_large';
    const nextBytes = totalBytes - recordBytes[index] + bytes;
    if (nextBytes > MAX_WORKTREE_SNAPSHOT_BYTES) return 'budget_exhausted';
    if (remainingRecoveryPatchBytes !== undefined) {
      const previousPatchBytes = recordPatchBytes[index];
      if (nextPatchBytes - previousPatchBytes > remainingRecoveryPatchBytes) {
        return 'budget_exhausted';
      }
      remainingRecoveryPatchBytes -= nextPatchBytes - previousPatchBytes;
    }
    records[index] = record;
    recordBytes[index] = bytes;
    recordDiffBytes[index] = nextDiffBytes;
    recordContentBytes[index] = nextContentBytes;
    recordPatchBytes[index] = nextPatchBytes;
    if (record.diff.status === 'available') patchCosts?.set(record, nextPatchBytes);
    totalBytes = nextBytes;
    return undefined;
  }

  async function readBlob(ref: string, path: string, maxBytes: number): Promise<Buffer> {
    const key = `${ref}\0${path}`;
    const cached = getCachedBlob(key);
    const knownOid = cached && !('error' in cached) ? cached.oid : undefined;
    let size: number;
    if (cached && !('error' in cached) && cached.size !== undefined) {
      size = cached.size;
    } else {
      const blob = `${ref}:${path}`;
      const sizeOutput = decodeWorktreeUtf8(await runGit(['cat-file', '-s', blob]));
      if (!sizeOutput.endsWith('\n')) throw new Error(CAPTURE_FAILED);
      size = parseCount(sizeOutput.slice(0, -1));
      setCachedBlob(key, { oid: knownOid, size });
    }
    if (size > maxBytes) throw new WorktreeFileCaptureError('too_large');
    const target = knownOid ?? `${ref}:${path}`;
    const bytes = await runGit(['cat-file', 'blob', target], { maxOutputBytes: maxBytes });
    if (bytes.length !== size) throw new WorktreeFileCaptureError('inconsistent');
    return bytes;
  }

  function takeBlobBatch(key: string): PendingBlob[] | undefined {
    const index = pendingBlobRequests.findIndex(entry => entry.key === key);
    if (index < 0) return undefined;
    pendingBlobRequests.splice(0, index);
    const batch: PendingBlob[] = [];
    let outputBytes = 0;
    let consumed = 0;
    for (const entry of pendingBlobRequests) {
      if (batch.length >= 256) break;
      const cached = getCachedBlob(entry.key);
      if (cached && ('error' in cached || cached.bytes !== undefined)) {
        consumed += 1;
        continue;
      }
      const responseBytes = entry.oid.length + 8 + String(entry.size).length + entry.size;
      if (batch.length > 0 && outputBytes + responseBytes > MAX_BLOB_BATCH_BYTES) break;
      batch.push(entry);
      outputBytes += responseBytes;
      consumed += 1;
    }
    pendingBlobRequests.splice(0, consumed);
    return batch.length > 0 ? batch : undefined;
  }

  async function fetchBlobBatch(batch: PendingBlob[]): Promise<void> {
    try {
      const output = await runGit(['cat-file', '--batch'], {
        stdin: `${batch.map(entry => entry.oid).join('\n')}\n`,
        maxOutputBytes: batch.reduce(
          (sum, entry) => sum + entry.oid.length + 8 + String(entry.size).length + entry.size,
          0
        ),
      });
      const fetched: PendingBlob[] = [];
      const fetchedBytes: Buffer[] = [];
      let offset = 0;
      for (const entry of batch) {
        const headerEnd = output.indexOf(0x0a, offset);
        if (headerEnd < 0) throw new Error(CAPTURE_FAILED);
        if (
          output.subarray(offset, headerEnd).toString('utf8') !== `${entry.oid} blob ${entry.size}`
        ) {
          throw new Error(CAPTURE_FAILED);
        }
        const start = headerEnd + 1;
        const end = start + entry.size;
        if (end >= output.length || output[end] !== 0x0a) throw new Error(CAPTURE_FAILED);
        const bytes = output.subarray(start, end);
        if (bytes.length !== entry.size) throw new Error(CAPTURE_FAILED);
        fetched.push(entry);
        fetchedBytes.push(bytes);
        offset = end + 1;
      }
      if (offset !== output.length) throw new Error(CAPTURE_FAILED);
      for (const [index, entry] of fetched.entries()) {
        const bytes = fetchedBytes[index];
        if (bytes === undefined) throw new Error(CAPTURE_FAILED);
        setCachedBlob(entry.key, { oid: entry.oid, size: entry.size, bytes });
      }
      return;
    } catch {
      // Isolate batch failures by reading each validated object individually.
    }
    for (const entry of batch) {
      try {
        const bytes = await runGit(['cat-file', 'blob', entry.oid], {
          maxOutputBytes: Math.max(1, entry.size + 1),
        });
        if (bytes.length !== entry.size) throw new WorktreeFileCaptureError('inconsistent');
        setCachedBlob(entry.key, { oid: entry.oid, size: entry.size, bytes });
      } catch (error) {
        setCachedBlob(entry.key, { error });
      }
    }
  }

  async function getBlob(ref: string, path: string, maxBytes: number): Promise<Buffer> {
    const key = `${ref}\0${path}`;
    const cached = getCachedBlob(key);
    if (cached) {
      if ('error' in cached) throw cached.error;
      if (cached.size !== undefined && cached.size > maxBytes) {
        throw new WorktreeFileCaptureError('too_large');
      }
      if (cached.bytes !== undefined) return cached.bytes;
    }
    const batch = takeBlobBatch(key);
    if (batch !== undefined) await fetchBlobBatch(batch);
    const after = getCachedBlob(key);
    if (after) {
      if ('error' in after) throw after.error;
      if (after.size !== undefined && after.size > maxBytes) {
        throw new WorktreeFileCaptureError('too_large');
      }
      if (after.bytes !== undefined) return after.bytes;
    }
    const bytes = await readBlob(ref, path, maxBytes);
    const existing = getCachedBlob(key);
    const oid = existing && !('error' in existing) ? existing.oid : undefined;
    setCachedBlob(key, { oid, size: bytes.length, bytes });
    return bytes;
  }

  async function prefetchBlobs(requests: BlobRequest[]): Promise<void> {
    pendingBlobRequests.length = 0;
    if (requests.length === 0) return;
    const unique = new Map<string, BlobRequest & { key: string }>();
    for (const request of requests) {
      if (/[\r\n]/.test(request.path)) continue;
      const key = `${request.ref}\0${request.path}`;
      const existing = unique.get(key);
      if (!existing || request.maxBytes > existing.maxBytes) {
        unique.set(key, { key, ...request });
      }
    }
    const entries = [...unique.values()];
    const needsCheck: Array<BlobRequest & { key: string }> = [];
    for (const entry of entries) {
      const cached = getCachedBlob(entry.key);
      if (!cached) {
        needsCheck.push(entry);
        continue;
      }
      if ('error' in cached || cached.bytes !== undefined) continue;
      if (cached.oid === undefined || cached.size === undefined) needsCheck.push(entry);
    }
    for (const chunk of chunkItems(
      needsCheck,
      entry => Buffer.byteLength(entry.ref) + 1 + Buffer.byteLength(entry.path),
      32 * 1024,
      256
    )) {
      let lines: string[] = [];
      try {
        const inputs = chunk.map(entry => `${entry.ref}:${entry.path}`);
        const checkBound = chunk.reduce(
          (sum, entry) =>
            sum + Buffer.byteLength(entry.ref) + 1 + Buffer.byteLength(entry.path) + 128,
          0
        );
        const output = decodeWorktreeUtf8(
          await runGit(['cat-file', '--batch-check'], {
            stdin: `${inputs.join('\n')}\n`,
            maxOutputBytes: checkBound,
          })
        );
        if (!output.endsWith('\n')) throw new Error(CAPTURE_FAILED);
        lines = output.slice(0, -1).split('\n');
        if (lines.length !== chunk.length) throw new Error(CAPTURE_FAILED);
      } catch {
        continue;
      }
      for (const [index, entry] of chunk.entries()) {
        const match = /^([0-9a-f]{40}|[0-9a-f]{64}) (blob|tree|commit|tag) (0|[1-9][0-9]*)$/.exec(
          lines[index]
        );
        if (!match || match[2] !== 'blob') {
          setCachedBlob(entry.key, { error: new Error(CAPTURE_FAILED) });
          continue;
        }
        let size: number;
        try {
          size = parseCount(match[3]);
        } catch (error) {
          setCachedBlob(entry.key, { error });
          continue;
        }
        setCachedBlob(entry.key, { oid: match[1], size });
      }
    }
    for (const entry of entries) {
      const cached = getCachedBlob(entry.key);
      if (!cached || 'error' in cached || cached.bytes !== undefined) continue;
      if (cached.oid === undefined || cached.size === undefined) continue;
      if (cached.size > entry.maxBytes) continue;
      pendingBlobRequests.push({ key: entry.key, oid: cached.oid, size: cached.size });
    }
  }

  async function fetchTrackedChunk(
    committed: boolean,
    beforeRef: string,
    paths: string[],
    limit: number
  ): Promise<void> {
    if (paths.length === 0) return;
    let output: Buffer;
    try {
      output = await runGit(
        [
          ...PATCH_ARGUMENTS,
          '--diff-filter=AMD',
          '--raw',
          '--numstat',
          '--abbrev=64',
          '-z',
          beforeRef,
          ...(committed ? [summary.comparison.head] : []),
          '--',
          ...paths,
        ],
        { maxOutputBytes: limit }
      );
    } catch (error) {
      if (paths.length > 1) {
        const midpoint = Math.ceil(paths.length / 2);
        await fetchTrackedChunk(committed, beforeRef, paths.slice(0, midpoint), limit);
        await fetchTrackedChunk(committed, beforeRef, paths.slice(midpoint), limit);
        return;
      }
      for (const path of paths) {
        trackedPatchEntries.set(trackedPatchKey(committed, beforeRef, path), {
          ok: false,
          error,
        });
      }
      return;
    }
    let entries: BatchDiffEntry[];
    try {
      entries = parseBatchDiffOutput(output);
      const expected = new Set(paths);
      const seen = new Set<string>();
      for (const entry of entries) {
        if (!expected.has(entry.file.path) || seen.has(entry.file.path)) {
          throw new Error(CAPTURE_FAILED);
        }
        seen.add(entry.file.path);
      }
    } catch (error) {
      if (paths.length > 1) {
        const midpoint = Math.ceil(paths.length / 2);
        await fetchTrackedChunk(committed, beforeRef, paths.slice(0, midpoint), limit);
        await fetchTrackedChunk(committed, beforeRef, paths.slice(midpoint), limit);
        return;
      }
      trackedPatchEntries.set(trackedPatchKey(committed, beforeRef, paths[0]), {
        ok: false,
        error,
      });
      return;
    }
    for (const entry of entries) {
      trackedPatchEntries.set(trackedPatchKey(committed, beforeRef, entry.file.path), {
        ok: true,
        ...entry,
      });
    }
    for (const path of paths) {
      const key = trackedPatchKey(committed, beforeRef, path);
      if (!trackedPatchEntries.has(key)) {
        trackedPatchEntries.set(key, {
          ok: false,
          error: new WorktreeFileCaptureError('inconsistent'),
        });
      }
    }
  }

  async function patchFromBytes(
    path: string,
    bytes: Buffer,
    mode: number | undefined,
    deleted: boolean,
    original?: { bytes: Buffer; mode: number }
  ): Promise<Buffer> {
    const directory = await mkdtemp(join(temporaryDirectory, 'file-'));
    try {
      const temporaryPath = original ? join(directory, 'b', path) : join(directory, path);
      await mkdir(dirname(temporaryPath), { recursive: true });
      await writeFile(temporaryPath, bytes, { mode });
      if (original) {
        const originalPath = join(directory, 'a', path);
        await mkdir(dirname(originalPath), { recursive: true });
        await writeFile(originalPath, original.bytes, { mode: original.mode });
        if (workload !== undefined) {
          await grantWorkloadReadAccess(workload, originalPath, directory);
        }
      }
      if (workload !== undefined) {
        await grantWorkloadReadAccess(workload, temporaryPath, directory);
      }
      const operand = path === '-' ? './-' : path;
      return await runGit(
        [
          ...PATCH_ARGUMENTS,
          ...(original ? ['--no-prefix'] : []),
          '--no-index',
          '--',
          ...(original
            ? [`a/${path}`, `b/${path}`]
            : deleted
              ? [operand, '/dev/null']
              : ['/dev/null', operand]),
        ],
        {
          cwd: directory,
          maxOutputBytes: maxPatchOutputBytes(MAX_WORKTREE_FILE_BYTES),
          allowDifferences: true,
          rawInput: true,
        }
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  const ordered = [...summary.files].sort(
    (left, right) =>
      Number(generated.has(left.path)) - Number(generated.has(right.path)) ||
      (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  );

  if (
    !(
      remainingRecoveryPatchBytes !== undefined &&
      remainingRecoveryPatchBytes < MIN_RECOVERY_PATCH_BYTES
    )
  ) {
    const mainBlobRequests: BlobRequest[] = [];
    for (const file of ordered) {
      if (!basicPatchEligible(file)) continue;
      const committed = file.scope === 'against-base-branch';
      const beforeRef =
        file.scope === 'uncommitted' ? summary.comparison.head : summary.comparison.mergeBase;
      if (file.tracked && (committed || file.status !== 'deleted')) continue;
      if (file.status === 'deleted') {
        mainBlobRequests.push({
          ref: beforeRef,
          path: file.path,
          maxBytes: maxPatchOutputBytes(MAX_WORKTREE_FILE_BYTES),
        });
      } else if (file.scope === undefined && !file.tracked && file.status === 'modified') {
        const mode = modes.get(worktreeFileIdentity(file));
        if (!mode || !['100644', '100755'].includes(mode.before)) continue;
        mainBlobRequests.push({
          ref: beforeRef,
          path: file.path,
          maxBytes: MAX_WORKTREE_FILE_BYTES,
        });
      }
    }
    await prefetchBlobs(mainBlobRequests);
  }

  for (const [fileIndex, file] of ordered.entries()) {
    if (
      remainingRecoveryPatchBytes !== undefined &&
      remainingRecoveryPatchBytes < MIN_RECOVERY_PATCH_BYTES
    ) {
      break;
    }
    const identity = worktreeFileIdentity(file);
    const committed = file.scope === 'against-base-branch';
    const beforeRef =
      file.scope === 'uncommitted' ? summary.comparison.head : summary.comparison.mergeBase;
    try {
      const failed = committed ? undefined : failedFiles.get(file.path);
      if (failed) throw new WorktreeFileCaptureError(failed);
      const mode = modes.get(identity);
      if (
        file.tracked &&
        (!mode ||
          !['000000', '100644', '100755'].includes(mode.before) ||
          !['000000', '100644', '100755'].includes(mode.after))
      ) {
        throw new WorktreeFileCaptureError('unsupported');
      }
      if (file.binary) throw new WorktreeFileCaptureError('binary');
      remainingTime();
      const cached = committed ? undefined : capturedUntracked.get(file.path);
      const state = committed
        ? undefined
        : (cached?.state ??
          (await inspectWorktreeFile(root, file.path, file.status === 'deleted')));
      const input: ContentInput = { state, bytes: cached?.bytes };
      contentInputs.set(identity, input);
      let patchBytes: Buffer;
      let stateVerified = false;
      if (file.tracked && (committed || file.status !== 'deleted')) {
        const groupKey = `${beforeRef}\0${committed ? '1' : '0'}`;
        if (!fetchedTrackedGroups.has(groupKey)) {
          fetchedTrackedGroups.add(groupKey);
          const pathSet = new Set<string>();
          const paths: string[] = [];
          for (const candidate of ordered.slice(fileIndex)) {
            const candidateCommitted = candidate.scope === 'against-base-branch';
            const candidateBeforeRef =
              candidate.scope === 'uncommitted'
                ? summary.comparison.head
                : summary.comparison.mergeBase;
            if (candidateCommitted !== committed || candidateBeforeRef !== beforeRef) continue;
            if (!requestsTrackedPatch(candidate) || pathSet.has(candidate.path)) continue;
            pathSet.add(candidate.path);
            paths.push(candidate.path);
          }
          if (!pathSet.has(file.path)) paths.push(file.path);
          const limit = trackedPatchOutputLimit();
          for (const chunk of chunkItems(
            paths,
            path => Buffer.byteLength(path) + 1,
            32 * 1024,
            200
          )) {
            await fetchTrackedChunk(committed, beforeRef, chunk, limit);
          }
        }
        const entry = trackedPatchEntries.get(trackedPatchKey(committed, beforeRef, file.path));
        if (!entry) throw new WorktreeFileCaptureError('inconsistent');
        if (!entry.ok) throw entry.error;
        if (entry.outputBytes > trackedPatchOutputLimit()) {
          throw new WorktreeFileCaptureError('too_large');
        }
        const currentFile = entry.file;
        const currentMode = entry.mode;
        if (
          currentFile.path !== file.path ||
          currentFile.status !== file.status ||
          currentFile.additions !== file.additions ||
          currentFile.deletions !== file.deletions ||
          currentFile.binary !== file.binary ||
          currentMode?.before !== mode?.before ||
          currentMode?.after !== mode?.after
        ) {
          throw new WorktreeFileCaptureError('inconsistent');
        }
        patchBytes = entry.patch;
      } else {
        const deleted = file.status === 'deleted';
        const recreated = file.scope === undefined && !file.tracked && file.status === 'modified';
        if (recreated && (!mode || !['100644', '100755'].includes(mode.before))) {
          throw new WorktreeFileCaptureError('unsupported');
        }
        if (!state) throw new Error(CAPTURE_FAILED);
        const readLimit = recreated
          ? MAX_WORKTREE_FILE_BYTES
          : maxPatchOutputBytes(MAX_WORKTREE_FILE_BYTES);
        let bytes: Buffer;
        if (deleted) {
          bytes = await getBlob(beforeRef, file.path, readLimit);
        } else if (cached?.bytes) {
          bytes = cached.bytes;
        } else {
          bytes = await readWorktreeFile(state, readLimit, remainingTime, {
            preVerified: true,
          });
          stateVerified = true;
        }
        input.bytes = bytes;
        if (isBinary(bytes)) throw new WorktreeFileCaptureError('binary');
        decodeWorktreeUtf8(bytes);
        if (
          file.countsComplete &&
          lineCount(bytes) !== (deleted ? file.deletions : file.additions)
        ) {
          throw new WorktreeFileCaptureError('inconsistent');
        }
        const original = recreated
          ? {
              bytes: await getBlob(beforeRef, file.path, MAX_WORKTREE_FILE_BYTES),
              mode: mode?.before === '100755' ? 0o755 : 0o644,
            }
          : undefined;
        if (original) {
          if (isBinary(original.bytes)) throw new WorktreeFileCaptureError('binary');
          decodeWorktreeUtf8(original.bytes);
        }
        const patchMode = deleted ? (mode?.before === '100755' ? 0o755 : 0o644) : state?.stat?.mode;
        if (original || needsGitQuoting(file.path)) {
          patchBytes = await patchFromBytes(file.path, bytes, patchMode, deleted, original);
        } else {
          patchBytes = patchInMemory(file.path, bytes, patchMode, deleted, objectFormat);
          if (patchBytes.length > maxPatchOutputBytes(MAX_WORKTREE_FILE_BYTES)) {
            throw new WorktreeFileCaptureError('too_large');
          }
        }
      }
      if (state && !stateVerified) await verifyWorktreeFile(state);
      remainingTime();
      if (isBinary(patchBytes)) throw new WorktreeFileCaptureError('binary');
      let patch = decodeWorktreeUtf8(patchBytes);
      if (file.path === '-' && patch.startsWith('diff --git a/./- b/./-\n')) {
        patch = patch
          .replace('diff --git a/./- b/./-\n', 'diff --git a/- b/-\n')
          .replace('\n--- /dev/null\n+++ b/./-\n', '\n--- /dev/null\n+++ b/-\n')
          .replace('\n--- a/./-\n+++ /dev/null\n', '\n--- a/-\n+++ /dev/null\n');
      }
      if (/^(?:Binary files .* differ|GIT binary patch)$/m.test(patch)) {
        throw new WorktreeFileCaptureError('binary');
      }
      if (!patch.startsWith('diff --git ') || !patch.endsWith('\n')) {
        throw new WorktreeFileCaptureError('capture_failed');
      }
      if (lineCount(patchBytes) > MAX_WORKTREE_PATCH_LINES) {
        throw new WorktreeFileCaptureError('line_limit');
      }
      if (file.tracked && file.status !== 'deleted' && state) {
        const afterHash = /^index [0-9a-f]+\.\.([0-9a-f]+)(?: [0-7]{6})?$/m.exec(patch)?.[1];
        if (afterHash) {
          const size = state.stat?.size;
          const retain =
            captureContent &&
            !committed &&
            size !== undefined &&
            size < MAX_WORKTREE_CONTENT_BYTES &&
            retainedContentBytes + size <= MAX_RETAINED_CONTENT_BYTES;
          const verification = await withStableWorktreeFile(
            state,
            remainingTime,
            async handle => {
              if (size !== undefined && size <= MAX_WORKTREE_FILE_BYTES) {
                const hash = createHash(objectFormat);
                hash.update(`blob ${size}\0`);
                const content = retain ? Buffer.alloc(size) : undefined;
                const chunk = content ?? Buffer.alloc(Math.min(Math.max(size, 1), 64 * 1024));
                let offset = 0;
                while (offset < size) {
                  remainingTime();
                  const length = Math.min(chunk.length, size - offset);
                  const { bytesRead } = content
                    ? await handle.read(content, offset, length, offset)
                    : await handle.read(chunk, 0, length, offset);
                  if (bytesRead === 0) throw new WorktreeFileCaptureError('inconsistent');
                  const start = content ? offset : 0;
                  hash.update(chunk.subarray(start, start + bytesRead));
                  offset += bytesRead;
                }
                if (hash.digest('hex') === afterHash) {
                  return { verified: true, content };
                }
              }
              const actualHash = await runGit(['hash-object', `--path=${file.path}`, '--stdin'], {
                stdinFd: handle.fd,
                maxOutputBytes: 65,
              });
              return {
                verified: decodeWorktreeUtf8(actualHash) === `${afterHash}\n`,
              };
            },
            { preVerified: true }
          );
          if (!verification.verified) throw new WorktreeFileCaptureError('inconsistent');
          if (verification.content) {
            input.bytes = verification.content;
            input.verifiedBytes = true;
            input.retainedBytes = true;
            retainedContentBytes += verification.content.length;
          }
        } else if (file.additions !== 0 || file.deletions !== 0) {
          throw new WorktreeFileCaptureError('inconsistent');
        }
      }
      const failure = replace({
        ...omittedRecord(summary.revision, file, 'budget_exhausted'),
        diff: { status: 'available', patch },
      });
      if (failure) throw new WorktreeFileCaptureError(failure);
      if (input.bytes && input.bytes.length >= MAX_WORKTREE_CONTENT_BYTES) {
        releaseContentBytes(input);
      }
    } catch (error) {
      const reason = fileOmissionReason(error);
      replace(omittedRecord(summary.revision, file, reason));
      const input = contentInputs.get(identity);
      if (input) releaseContentBytes(input);
      if (!['too_large', 'line_limit', 'budget_exhausted'].includes(reason)) {
        contentInputs.delete(identity);
      }
    } finally {
      if (!committed) capturedUntracked.delete(file.path);
      trackedPatchEntries.delete(trackedPatchKey(committed, beforeRef, file.path));
      if (
        file.status === 'deleted' ||
        (file.scope === undefined && !file.tracked && file.status === 'modified')
      ) {
        releaseCachedBlobBytes(`${beforeRef}\0${file.path}`);
      }
    }
  }
  trackedPatchEntries.clear();
  pendingBlobRequests.length = 0;

  const contentBlobRequests: BlobRequest[] = [];
  for (const file of captureContent ? ordered : []) {
    const identity = worktreeFileIdentity(file);
    const input = contentInputs.get(identity);
    const index = indices.get(identity);
    if (!input || index === undefined) continue;
    if (file.status === 'deleted') {
      if (input.bytes) continue;
      const beforeRef =
        file.scope === 'uncommitted' ? summary.comparison.head : summary.comparison.mergeBase;
      contentBlobRequests.push({
        ref: beforeRef,
        path: file.path,
        maxBytes: MAX_WORKTREE_CONTENT_BYTES - 1,
      });
    } else if (file.scope === 'against-base-branch') {
      contentBlobRequests.push({
        ref: summary.comparison.head,
        path: file.path,
        maxBytes: MAX_WORKTREE_CONTENT_BYTES - 1,
      });
    }
  }
  await prefetchBlobs(contentBlobRequests);

  for (const file of captureContent ? ordered : []) {
    const identity = worktreeFileIdentity(file);
    const input = contentInputs.get(identity);
    const index = indices.get(identity);
    if (!input || index === undefined) continue;
    const record = records[index];
    try {
      remainingTime();
      let bytes: Buffer;
      if (file.status === 'deleted') {
        const beforeRef =
          file.scope === 'uncommitted' ? summary.comparison.head : summary.comparison.mergeBase;
        bytes =
          input.bytes ?? (await getBlob(beforeRef, file.path, MAX_WORKTREE_CONTENT_BYTES - 1));
        if (input.state) await verifyWorktreeFile(input.state);
      } else if (file.scope === 'against-base-branch') {
        bytes = await getBlob(summary.comparison.head, file.path, MAX_WORKTREE_CONTENT_BYTES - 1);
      } else {
        if (!input.state?.stat || input.state.stat.size >= MAX_WORKTREE_CONTENT_BYTES) {
          throw new WorktreeFileCaptureError('too_large');
        }
        if (input.bytes) {
          if (!input.verifiedBytes) await verifyWorktreeFile(input.state);
          bytes = input.bytes;
        } else {
          bytes = await readWorktreeFile(
            input.state,
            MAX_WORKTREE_CONTENT_BYTES - 1,
            remainingTime,
            { preVerified: true }
          );
        }
      }
      remainingTime();
      if (isBinary(bytes)) throw new WorktreeFileCaptureError('binary');
      const text = decodeWorktreeUtf8(bytes);
      if (bytes.length >= MAX_WORKTREE_CONTENT_BYTES)
        throw new WorktreeFileCaptureError('too_large');
      if (lineCount(bytes) > MAX_WORKTREE_CONTENT_LINES) {
        throw new WorktreeFileCaptureError('line_limit');
      }
      const failure = replace({
        ...record,
        content: {
          status: 'available',
          source: file.status === 'deleted' ? 'deleted-original' : 'current',
          text,
        },
      });
      if (failure) throw new WorktreeFileCaptureError(failure);
    } catch (error) {
      const reason = fileOmissionReason(error);
      if (reason === 'inconsistent') {
        replace(omittedRecord(summary.revision, file, reason));
      } else {
        replace({ ...record, content: { status: 'unavailable', reason } });
      }
    } finally {
      let blobKey: string | undefined;
      if (file.status === 'deleted') {
        const beforeRef =
          file.scope === 'uncommitted' ? summary.comparison.head : summary.comparison.mergeBase;
        blobKey = `${beforeRef}\0${file.path}`;
      } else if (file.scope === 'against-base-branch') {
        blobKey = `${summary.comparison.head}\0${file.path}`;
      }
      if (blobKey !== undefined) deleteCachedBlob(blobKey);
      releaseContentBytes(input);
      contentInputs.delete(identity);
    }
  }
  for (const input of contentInputs.values()) releaseContentBytes(input);
  contentInputs.clear();
  pendingBlobRequests.length = 0;
  blobCache.clear();
  blobCacheBytes = 0;
  return records;
}
