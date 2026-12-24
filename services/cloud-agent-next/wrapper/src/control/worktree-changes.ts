import fs, { type Stats } from 'node:fs';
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
type SnapshotGit = (
  args: string[],
  options?: {
    cwd?: string;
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

function sameDirectory(before: Stats, after: Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode;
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
  const fullPath = join(directory, path);
  const parentPath = dirname(fullPath);
  if ((await realpath(parentPath)) !== parentPath) {
    throw new WorktreeFileCaptureError('unsupported');
  }
  if (loadLibc() === null) throw new WorktreeFileCaptureError('capture_failed');
  const relativeParent = dirname(path);
  const parentInput = relativeParent === '.' ? '' : relativeParent;
  const pinned = openPinnedDirectoryPath(directory, parentInput, 'inconsistent');
  const parentFd = pinned.fd;
  try {
    const name = basename(fullPath);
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
    const state = captured ? await inspectWorktreeFile(directory, path) : undefined;
    if (state) {
      const stateParent = state.parents[state.parents.length - 1];
      if (
        !sameFile(state.stat, before) ||
        !stateParent?.stat ||
        !sameDirectory(stateParent.stat, fs.fstatSync(parentFd))
      ) {
        throw new Error(CAPTURE_FAILED);
      }
    }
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
      if (state) {
        await verifyWorktreeFile(state);
        if (complete && !file.binary && bytes.length <= MAX_WORKTREE_FILE_BYTES) {
          captured?.set(path, { bytes, state });
        }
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
          reservedBytes: MAX_WORKTREE_CHANGES_BYTES + Buffer.byteLength(',"recovery":'),
          workload,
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
      let remaining = MAX_WORKTREE_CHANGES_BYTES - encodedBytes({ files: recoveryFiles });
      let recoveryRecords: WorktreeFileRecord[];
      if (summary.truncated) {
        recoveryRecords = await collectSnapshotFiles({
          root,
          temporaryDirectory,
          summary: recoverySummary,
          generated,
          modes,
          capturedUntracked: new Map(capturedUntracked),
          failedFiles,
          runGit: snapshotGit,
          remainingTime: remainingFileTime,
          captureContent: false,
          recoveryBudget: remaining,
          workload,
        });
      } else {
        const reusedRecords = new Map<number, WorktreeFileRecord>();
        const pendingIndices: number[] = [];
        let reusedBytes = 0;
        let reusableRemaining = remaining;
        for (const [index, file] of recoverySummary.files.entries()) {
          const display = ambiguousDisplayPaths.has(file.path)
            ? undefined
            : displayByPath.get(file.path);
          if (
            display?.file.status === file.status &&
            display.record !== undefined &&
            (display.record.diff.status === 'available' ||
              REUSABLE_DISPLAY_OMISSIONS.has(display.record.diff.reason))
          ) {
            reusedRecords.set(index, display.record);
            if (display.record.diff.status === 'available') {
              const metadata = recoveryFiles[index];
              const extra =
                encodedBytes({ ...metadata, patch: display.record.diff.patch }) -
                encodedBytes(metadata);
              if (extra <= reusableRemaining) {
                reusedBytes += extra;
                reusableRemaining -= extra;
              }
            }
          } else {
            pendingIndices.push(index);
          }
        }
        const pendingFiles: WorktreeChangesFile[] = [];
        for (const index of pendingIndices) pendingFiles.push(recoverySummary.files[index]);
        const pendingRecords =
          pendingFiles.length === 0
            ? []
            : await collectSnapshotFiles({
                root,
                temporaryDirectory,
                summary: { ...recoverySummary, files: pendingFiles },
                generated,
                modes,
                capturedUntracked: new Map(capturedUntracked),
                failedFiles,
                runGit: snapshotGit,
                remainingTime: remainingFileTime,
                captureContent: false,
                recoveryBudget: Math.max(0, remaining - reusedBytes),
                workload,
              });
        recoveryRecords = new Array<WorktreeFileRecord>(recoverySummary.files.length);
        for (const [index, record] of reusedRecords) recoveryRecords[index] = record;
        for (const [pendingIndex, index] of pendingIndices.entries()) {
          recoveryRecords[index] = pendingRecords[pendingIndex];
        }
      }
      for (const [index, record] of recoveryRecords.entries()) {
        if (record.diff.status !== 'available') continue;
        const file = recoveryFiles[index];
        const extra = encodedBytes({ ...file, patch: record.diff.patch }) - encodedBytes(file);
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
  captureContent = true,
  reservedBytes = 0,
  recoveryBudget,
  workload,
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
  captureContent?: boolean;
  reservedBytes?: number;
  recoveryBudget?: number;
  workload?: WorkloadIdentity;
}): Promise<WorktreeFileRecord[]> {
  const records = summary.files.map(file =>
    omittedRecord(summary.revision, file, 'budget_exhausted')
  );
  let totalBytes = encodedBytes({ summary, files: records }) + reservedBytes;
  const indices = new Map(records.map((record, index) => [worktreeFileIdentity(record), index]));
  const contentInputs = new Map<string, { state?: WorktreeFileState; bytes?: Buffer }>();
  const recoveryBudgetActive = recoveryBudget !== undefined;
  let recoveryRemaining = recoveryBudget ?? 0;

  function recoveryLimit(maxBytes: number): number {
    if (!recoveryBudgetActive) return maxBytes;
    return Math.min(maxBytes, Math.max(0, recoveryRemaining));
  }

  function patchCommandLimit(path: string): number {
    if (!recoveryBudgetActive) return MAX_WORKTREE_FILE_BYTES + 64 * 1024;
    return Math.min(
      MAX_WORKTREE_FILE_BYTES + 64 * 1024,
      Math.max(0, recoveryRemaining) + 2 * Buffer.byteLength(path) + 1024
    );
  }

  function replace(record: WorktreeFileRecord): FileOmissionReason | undefined {
    const index = indices.get(worktreeFileIdentity(record));
    if (index === undefined) throw new Error(CAPTURE_FAILED);
    const bytes = encodedBytes(record);
    if (bytes > MAX_WORKTREE_FILE_BYTES) return 'too_large';
    if (recoveryBudgetActive) {
      if (record.diff.status === 'available') {
        const file = summary.files[index];
        const metadata = { path: file.path, status: file.status };
        const extra =
          encodedBytes({ ...metadata, patch: record.diff.patch }) - encodedBytes(metadata);
        if (extra > recoveryRemaining) return 'budget_exhausted';
        recoveryRemaining -= extra;
      }
      records[index] = record;
      return undefined;
    }
    const nextBytes = totalBytes - encodedBytes(records[index]) + bytes;
    if (nextBytes > MAX_WORKTREE_SNAPSHOT_BYTES) return 'budget_exhausted';
    records[index] = record;
    totalBytes = nextBytes;
    return undefined;
  }

  async function readBlob(ref: string, path: string, maxBytes: number): Promise<Buffer> {
    const blob = `${ref}:${path}`;
    const sizeOutput = decodeWorktreeUtf8(await runGit(['cat-file', '-s', blob]));
    if (!sizeOutput.endsWith('\n')) throw new Error(CAPTURE_FAILED);
    const size = parseCount(sizeOutput.slice(0, -1));
    if (size > maxBytes) throw new WorktreeFileCaptureError('too_large');
    const bytes = await runGit(['cat-file', 'blob', blob], { maxOutputBytes: maxBytes });
    if (bytes.length !== size) throw new WorktreeFileCaptureError('inconsistent');
    return bytes;
  }

  async function patchFromBytes(
    path: string,
    bytes: Buffer,
    mode: number | undefined,
    deleted: boolean,
    maxOutputBytes: number,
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
          maxOutputBytes,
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

  for (const file of ordered) {
    if (recoveryBudgetActive && recoveryRemaining <= 0) break;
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
      if (cached?.state) await verifyWorktreeFile(cached.state);
      const input = { state, bytes: cached?.bytes };
      contentInputs.set(identity, input);
      let patchBytes: Buffer;
      if (file.tracked && (committed || file.status !== 'deleted')) {
        const output = await runGit(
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
            file.path,
          ],
          { maxOutputBytes: patchCommandLimit(file.path) }
        );
        const separator = output.indexOf('\0\0');
        if (separator < 0) throw new WorktreeFileCaptureError('inconsistent');
        const currentModes = new Map<string, FileModes>();
        const current = parseWorktreeDiff(
          decodeWorktreeUtf8(output.subarray(0, separator + 1)),
          currentModes
        );
        const currentFile = current[0];
        const currentMode = currentModes.get(file.path);
        if (
          current.length !== 1 ||
          !currentFile ||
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
        patchBytes = output.subarray(separator + 2);
      } else {
        const deleted = file.status === 'deleted';
        const recreated = file.scope === undefined && !file.tracked && file.status === 'modified';
        if (recreated && (!mode || !['100644', '100755'].includes(mode.before))) {
          throw new WorktreeFileCaptureError('unsupported');
        }
        if (!state) throw new Error(CAPTURE_FAILED);
        const bytes = deleted
          ? await readBlob(beforeRef, file.path, recoveryLimit(MAX_WORKTREE_FILE_BYTES))
          : (cached?.bytes ??
            (await readWorktreeFile(
              state,
              recreated ? MAX_WORKTREE_FILE_BYTES : recoveryLimit(MAX_WORKTREE_FILE_BYTES),
              remainingTime,
              { preVerified: true }
            )));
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
              bytes: await readBlob(beforeRef, file.path, MAX_WORKTREE_FILE_BYTES),
              mode: mode?.before === '100755' ? 0o755 : 0o644,
            }
          : undefined;
        if (original) {
          if (isBinary(original.bytes)) throw new WorktreeFileCaptureError('binary');
          decodeWorktreeUtf8(original.bytes);
        }
        patchBytes = await patchFromBytes(
          file.path,
          bytes,
          deleted ? (mode?.before === '100755' ? 0o755 : 0o644) : state?.stat?.mode,
          deleted,
          recoveryLimit(MAX_WORKTREE_FILE_BYTES),
          original
        );
      }
      if (state) await verifyWorktreeFile(state);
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
          const actualHash = await withStableWorktreeFile(
            state,
            remainingTime,
            handle =>
              runGit(['hash-object', `--path=${file.path}`, '--stdin'], {
                stdinFd: handle.fd,
                maxOutputBytes: 65,
              }),
            { preVerified: true }
          );
          if (decodeWorktreeUtf8(actualHash) !== `${afterHash}\n`) {
            throw new WorktreeFileCaptureError('inconsistent');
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
      if (input.bytes && input.bytes.length >= MAX_WORKTREE_CONTENT_BYTES) input.bytes = undefined;
    } catch (error) {
      const reason = fileOmissionReason(error);
      replace(omittedRecord(summary.revision, file, reason));
      const input = contentInputs.get(identity);
      if (input) input.bytes = undefined;
      if (!['too_large', 'line_limit', 'budget_exhausted'].includes(reason)) {
        contentInputs.delete(identity);
      }
    } finally {
      if (!committed) capturedUntracked.delete(file.path);
    }
  }

  for (const file of captureContent ? ordered : []) {
    const identity = worktreeFileIdentity(file);
    const input = contentInputs.get(identity);
    const index = indices.get(identity);
    if (!input || index === undefined) continue;
    const record = records[index];
    try {
      remainingTime();
      if (input.state) await verifyWorktreeFile(input.state);
      let bytes: Buffer;
      let stateVerified = false;
      if (file.status === 'deleted') {
        const beforeRef =
          file.scope === 'uncommitted' ? summary.comparison.head : summary.comparison.mergeBase;
        if (input.bytes) {
          bytes = input.bytes;
          stateVerified = true;
        } else {
          bytes = await readBlob(beforeRef, file.path, MAX_WORKTREE_CONTENT_BYTES - 1);
        }
      } else if (file.scope === 'against-base-branch') {
        bytes = await readBlob(summary.comparison.head, file.path, MAX_WORKTREE_CONTENT_BYTES - 1);
      } else {
        if (!input.state?.stat || input.state.stat.size >= MAX_WORKTREE_CONTENT_BYTES) {
          throw new WorktreeFileCaptureError('too_large');
        }
        if (input.bytes) {
          bytes = input.bytes;
          stateVerified = true;
        } else {
          bytes = await readWorktreeFile(
            input.state,
            MAX_WORKTREE_CONTENT_BYTES - 1,
            remainingTime,
            { preVerified: true }
          );
          stateVerified = true;
        }
      }
      if (input.state && !stateVerified) await verifyWorktreeFile(input.state);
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
    }
  }
  return records;
}
