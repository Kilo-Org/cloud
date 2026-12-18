import { createHash } from 'node:crypto';
import { constants } from 'fs';
import { lstat, mkdir, mkdtemp, open, readlink, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import {
  MAX_WORKTREE_CHANGES_BYTES,
  MAX_WORKTREE_CHANGES_FILES,
  sessionGitSummaryPayloadSchema,
  sessionGitSummaryResultSchema,
  worktreeChangesFileSchema,
  type SessionGitSummaryPayload,
  type SessionGitSummaryResult,
  type WorktreeChangesFile,
} from '../../../src/shared/sandbox-control-protocol.js';
import {
  MAX_WORKTREE_CONTENT_BYTES,
  MAX_WORKTREE_CONTENT_LINES,
  MAX_WORKTREE_FILE_BYTES,
  MAX_WORKTREE_PATCH_LINES,
  MAX_WORKTREE_SNAPSHOT_BYTES,
  WORKTREE_FILE_SCHEMA_VERSION,
  sessionGitSnapshotResultSchema,
  worktreeFileIdentity,
  worktreeRecoverySchema,
  type SessionGitSnapshotPayload,
  type SessionGitSnapshotResult,
  type WorktreeFileRecord,
  type WorktreeRecovery,
} from '../../../src/shared/worktree-changes-wire.js';
import { git, withTimeoutAndAbort } from '../utils.js';
import {
  WorktreeFileCaptureError,
  decodeWorktreeUtf8,
  fileOmissionReason,
  inspectWorktreeFile,
  isBinary,
  lineCount,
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
    stdin?: string | Buffer;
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
  if ((await realpath(dirname(fullPath))) !== dirname(fullPath)) {
    throw new WorktreeFileCaptureError('unsupported');
  }
  const before = await lstat(fullPath);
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
    const target = await readlink(fullPath, { encoding: 'buffer' });
    budget.remaining -= target.length;
    if (budget.remaining < 0 || !sameFile(before, await lstat(fullPath))) {
      throw new Error(CAPTURE_FAILED);
    }
    checkDeadline();
    return { ...file, additions: lineCount(target), countsComplete: true };
  }
  if (!before.isFile()) throw new WorktreeFileCaptureError('unsupported');
  const state = captured ? await inspectWorktreeFile(directory, path) : undefined;

  const handle = await open(
    fullPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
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
    if (!sameFile(before, await handle.stat()) || !sameFile(before, await lstat(fullPath))) {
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
    await handle.close();
  }
}

export type WorktreeCaptureGitEnvironment = {
  /** The prepared per-worktree environment (HOME + credential helper + profile). */
  env?: NodeJS.ProcessEnv;
  /** Managed host arguments, e.g. GitHub proactive auth for lazy fetches. */
  configArgs?: readonly string[];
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
    const preparedEnvironment = gitEnvironment?.env;
    const captureEnvironment: NodeJS.ProcessEnv = {
      ...(preparedEnvironment ?? {}),
      PATH: preparedEnvironment?.PATH ?? process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_LITERAL_PATHSPECS: '1',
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
        stdin?: string | Buffer;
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
          '-c',
          'core.fsmonitor=false',
          '-c',
          'diff.autoRefreshIndex=false',
          '-c',
          'diff.suppressBlankEmpty=false',
          ...(gitEnvironment?.configArgs ?? []),
          ...(options.rawInput
            ? ['-c', 'core.autocrlf=false', '-c', 'core.attributesFile=/dev/null']
            : []),
          ...args,
        ],
        {
          cwd: options.cwd ?? root,
          stdinFd: options.stdinFd,
          stdin: options.stdin,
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

    if ((await command(['rev-parse', '--show-prefix'])) !== '\n') throw new Error(CAPTURE_FAILED);
    const baseRef = payload.baseRef ?? (await resolveDefaultBase());
    await command(['check-ref-format', '--allow-onelevel', baseRef]);
    const head = await resolveCommit('HEAD');
    const base = await resolveCommit(baseRef);
    const mergeBaseOutput = await command(['merge-base', head, base]);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/.test(mergeBaseOutput)) {
      throw new Error(CAPTURE_FAILED);
    }
    const mergeBase = mergeBaseOutput.slice(0, -1);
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
    const uncommitted = await trackedChanges('uncommitted', [head]);
    const committed = await trackedChanges('against-base-branch', [mergeBase, head]);
    const combined = includeFiles ? await trackedChanges(undefined, [mergeBase]) : [];
    const tracked = [...uncommitted, ...committed];
    const untrackedPaths = nulRecords(
      await command(['ls-files', '--others', '--exclude-standard', '-z'])
    ).map(parsePath);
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
    const candidates = [...combined, ...recoveryUntracked];
    const uniquePaths = new Map<string, { path: string }>();
    if (includeFiles) {
      for (const file of [...summary.files, ...candidates]) {
        uniquePaths.set(file.path, { path: file.path });
      }
    }
    const generated = includeFiles
      ? await generatedPaths([...uniquePaths.values()], snapshotGit)
      : new Set<string>();
    const files = includeFiles
      ? await collectSnapshotFiles({
          root,
          summary,
          modes,
          capturedUntracked: new Map(capturedUntracked),
          failedFiles,
          runGit: snapshotGit,
          remainingTime: remainingFileTime,
          generated,
          reservedBytes: MAX_WORKTREE_CHANGES_BYTES + Buffer.byteLength(',"recovery":'),
        })
      : [];
    let recovery: WorktreeRecovery | undefined;
    if (includeFiles) {
      const recoverySummary: SessionGitSummaryResult = { ...summary, files: [], truncated: false };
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
      const recoveryRecords = await collectSnapshotFiles({
        root,
        summary: recoverySummary,
        modes,
        capturedUntracked: new Map(capturedUntracked),
        failedFiles,
        runGit: snapshotGit,
        remainingTime: remainingFileTime,
        generated,
        captureContent: false,
      });
      const recoveryFiles: WorktreeRecovery['files'] = recoverySummary.files.map(file => ({
        path: file.path,
        status: file.status,
      }));
      let remaining = MAX_WORKTREE_CHANGES_BYTES - encodedBytes({ files: recoveryFiles });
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
    if (
      (await resolveCommit('HEAD')) !== head ||
      (await resolveCommit(baseRef)) !== base ||
      (payload.baseRef === undefined && (await resolveDefaultBase()) !== baseRef)
    ) {
      throw new Error(CAPTURE_FAILED);
    }
    remainingTime();
    const snapshot = { summary, files, ...(recovery === undefined ? {} : { recovery }) };
    return includeFiles ? sessionGitSnapshotResultSchema.parse(snapshot) : snapshot;
  }

  try {
    return await withTimeoutAndAbort(capture(), {
      timeoutMs: CAPTURE_TIMEOUT_MS,
      timeoutMessage: CAPTURE_FAILED,
      signal: captureSignal,
      abortMessage: CAPTURE_FAILED,
    });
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

async function generatedPaths(
  files: ReadonlyArray<Pick<WorktreeChangesFile, 'path'>>,
  runGit: SnapshotGit
) {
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

const DIFF_GIT_PREFIX = 'diff --git ';
const DIFF_GIT_PREFIX_BYTES = Buffer.from(DIFF_GIT_PREFIX, 'utf8');
const DIFF_GIT_BLOCK_BREAK = Buffer.from(`\n${DIFF_GIT_PREFIX}`, 'utf8');
const CONTEXT_LINES = 10;
const MAX_MYERS_DISTANCE = 1024;

function gitPathNeedsQuote(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || character === '"' || character === '\\') return true;
  }
  return false;
}

function quotedGitPath(value: string): string {
  if (!gitPathNeedsQuote(value)) return value;
  let quoted = '"';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (character === '\\') quoted += '\\\\';
    else if (character === '"') quoted += '\\"';
    else if (code === 0x07) quoted += '\\a';
    else if (code === 0x08) quoted += '\\b';
    else if (code === 0x09) quoted += '\\t';
    else if (code === 0x0a) quoted += '\\n';
    else if (code === 0x0b) quoted += '\\v';
    else if (code === 0x0c) quoted += '\\f';
    else if (code === 0x0d) quoted += '\\r';
    else if (code < 0x20 || code === 0x7f) quoted += `\\${code.toString(8).padStart(3, '0')}`;
    else quoted += character;
  }
  return `${quoted}"`;
}

function gitPath(prefix: string, path: string): string {
  return quotedGitPath(`${prefix}${path}`);
}

function gitHeaderPath(prefix: string, path: string): string {
  const full = `${prefix}${path}`;
  if (gitPathNeedsQuote(full)) return quotedGitPath(full);
  return full.includes(' ') ? `${full}\t` : full;
}

function splitPatchLines(text: string): string[] {
  if (text === '') return [];
  const parts = text.split('\n');
  const lines: string[] = [];
  for (let index = 0; index < parts.length - 1; index += 1) {
    lines.push(`${parts[index]}\n`);
  }
  if (parts[parts.length - 1] !== '') lines.push(parts[parts.length - 1]);
  return lines;
}

type DiffLine = { type: ' ' | '-' | '+'; text: string };

function diffMiddle(oldLines: string[], newLines: string[]): DiffLine[] | undefined {
  const oldCount = oldLines.length;
  const newCount = newLines.length;
  if (oldCount === 0) return newLines.map(text => ({ type: '+', text }));
  if (newCount === 0) return oldLines.map(text => ({ type: '-', text }));

  const max = oldCount + newCount;
  const offset = max + 1;
  const distanceLimit = Math.min(max, MAX_MYERS_DISTANCE);
  const frontier = new Int32Array(2 * max + 3);
  frontier[offset + 1] = 0;
  const trace: Int32Array[] = [];
  let found = -1;
  for (let distance = 0; distance <= distanceLimit; distance += 1) {
    const snapshot = new Int32Array(2 * distance + 1);
    for (let diagonal = -distance; diagonal <= distance; diagonal += 1) {
      snapshot[diagonal + distance] = frontier[offset + diagonal];
    }
    trace.push(snapshot);
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      let x: number;
      if (
        diagonal === -distance ||
        (diagonal !== distance && frontier[offset + diagonal - 1] < frontier[offset + diagonal + 1])
      ) {
        x = frontier[offset + diagonal + 1];
      } else {
        x = frontier[offset + diagonal - 1] + 1;
      }
      let y = x - diagonal;
      while (x < oldCount && y < newCount && oldLines[x] === newLines[y]) {
        x += 1;
        y += 1;
      }
      frontier[offset + diagonal] = x;
      if (x >= oldCount && y >= newCount) {
        found = distance;
        break;
      }
    }
    if (found >= 0) break;
  }
  if (found < 0) return undefined;
  const reversed: DiffLine[] = [];
  let x = oldCount;
  let y = newCount;
  for (let distance = found; distance > 0; distance -= 1) {
    const snapshot = trace[distance];
    const diagonal = x - y;
    let previousDiagonal: number;
    if (
      diagonal === -distance ||
      (diagonal !== distance &&
        snapshot[diagonal - 1 + distance] < snapshot[diagonal + 1 + distance])
    ) {
      previousDiagonal = diagonal + 1;
    } else {
      previousDiagonal = diagonal - 1;
    }
    const previousX = snapshot[previousDiagonal + distance];
    const previousY = previousX - previousDiagonal;
    while (x > previousX && y > previousY) {
      reversed.push({ type: ' ', text: oldLines[x - 1] });
      x -= 1;
      y -= 1;
    }
    if (x === previousX) {
      reversed.push({ type: '+', text: newLines[y - 1] });
      y -= 1;
    } else {
      reversed.push({ type: '-', text: oldLines[x - 1] });
      x -= 1;
    }
  }
  while (x > 0 && y > 0) {
    reversed.push({ type: ' ', text: oldLines[x - 1] });
    x -= 1;
    y -= 1;
  }
  return reversed.reverse();
}

function myersDiff(oldLines: string[], newLines: string[]): DiffLine[] | undefined {
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const operations: DiffLine[] = [];
  for (let index = 0; index < prefix; index += 1) {
    operations.push({ type: ' ', text: oldLines[index] });
  }
  const middle = diffMiddle(
    oldLines.slice(prefix, oldLines.length - suffix),
    newLines.slice(prefix, newLines.length - suffix)
  );
  if (!middle) return undefined;
  for (const operation of middle) operations.push(operation);
  for (let index = oldLines.length - suffix; index < oldLines.length; index += 1) {
    operations.push({ type: ' ', text: oldLines[index] });
  }
  return operations;
}

function blobHashHex(algorithm: 'sha1' | 'sha256', text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  const hash = createHash(algorithm);
  hash.update(`blob ${bytes.length}\0`);
  hash.update(bytes);
  return hash.digest('hex');
}

function formatHunkRange(start: number, count: number): string {
  return count === 1 ? `${start}` : `${start},${count}`;
}

function gitModeFromStat(mode: number | undefined): '100644' | '100755' {
  return mode !== undefined && (mode & 0o100) !== 0 ? '100755' : '100644';
}

type PatchSide = { text: string; mode: '100644' | '100755' };

function buildUnifiedPatch(input: {
  path: string;
  before?: PatchSide;
  after?: PatchSide;
  hashAlgorithm: 'sha1' | 'sha256';
  hashLength: number;
}): Buffer | undefined {
  const { path, before, after, hashAlgorithm, hashLength } = input;
  if (before && after && before.text === after.text && before.mode === after.mode) {
    return Buffer.alloc(0);
  }
  const zeroHash = '0'.repeat(hashLength);
  const oldHash = before ? blobHashHex(hashAlgorithm, before.text) : zeroHash;
  const newHash = after ? blobHashHex(hashAlgorithm, after.text) : zeroHash;
  let output = `${DIFF_GIT_PREFIX}${gitPath('a/', path)} ${gitPath('b/', path)}\n`;
  if (!before && after) output += `new file mode ${after.mode}\n`;
  else if (before && !after) output += `deleted file mode ${before.mode}\n`;
  else if (before && after && before.mode !== after.mode) {
    output += `old mode ${before.mode}\nnew mode ${after.mode}\n`;
  }
  if (!before || !after || before.mode !== after.mode) {
    output += `index ${oldHash}..${newHash}\n`;
  } else {
    output += `index ${oldHash}..${newHash} ${after.mode}\n`;
  }

  const operations = myersDiff(
    before ? splitPatchLines(before.text) : [],
    after ? splitPatchLines(after.text) : []
  );
  if (!operations) return undefined;
  const changeIndices: number[] = [];
  for (let index = 0; index < operations.length; index += 1) {
    if (operations[index].type !== ' ') changeIndices.push(index);
  }
  if (changeIndices.length === 0) return Buffer.from(output, 'utf8');

  const groups: Array<{ start: number; end: number }> = [];
  let groupStart = changeIndices[0];
  let groupEnd = changeIndices[0];
  for (let index = 1; index < changeIndices.length; index += 1) {
    const next = changeIndices[index];
    if (next - groupEnd - 1 <= CONTEXT_LINES * 2) {
      groupEnd = next;
    } else {
      groups.push({ start: groupStart, end: groupEnd });
      groupStart = next;
      groupEnd = next;
    }
  }
  groups.push({ start: groupStart, end: groupEnd });

  const oldBefore = new Int32Array(operations.length + 1);
  const newBefore = new Int32Array(operations.length + 1);
  for (let index = 0; index < operations.length; index += 1) {
    oldBefore[index + 1] = oldBefore[index] + (operations[index].type === '+' ? 0 : 1);
    newBefore[index + 1] = newBefore[index] + (operations[index].type === '-' ? 0 : 1);
  }

  output += `--- ${before ? gitHeaderPath('a/', path) : '/dev/null'}\n`;
  output += `+++ ${after ? gitHeaderPath('b/', path) : '/dev/null'}\n`;
  for (const group of groups) {
    const from = Math.max(0, group.start - CONTEXT_LINES);
    const to = Math.min(operations.length, group.end + CONTEXT_LINES + 1);
    const oldCount = oldBefore[to] - oldBefore[from];
    const newCount = newBefore[to] - newBefore[from];
    const oldStart = oldCount === 0 ? oldBefore[from] : oldBefore[from] + 1;
    const newStart = newCount === 0 ? newBefore[from] : newBefore[from] + 1;
    output += `@@ -${formatHunkRange(oldStart, oldCount)} +${formatHunkRange(newStart, newCount)} @@\n`;
    for (let index = from; index < to; index += 1) {
      const operation = operations[index];
      output += operation.type + operation.text;
      if (!operation.text.endsWith('\n')) output += '\n\\ No newline at end of file\n';
    }
  }
  return Buffer.from(output, 'utf8');
}

type BlobRequest = { ref: string; path: string; maxBytes: number };
type BlobRequestItem = BlobRequest & { key: string };
type BlobCacheEntry = { oid?: string; size?: number; bytes?: Buffer; error?: Error };

function isSingleBlobPath(path: string): boolean {
  return path.includes('\n') || path.includes('\r');
}

function createBlobReader(runGit: SnapshotGit) {
  const cache = new Map<string, BlobCacheEntry>();
  const zeroHashRegex = /^([0-9a-f]{40}|[0-9a-f]{64}) (blob|tree|commit|tag) (0|[1-9][0-9]*)$/;
  const batchHeaderRegex = /^([0-9a-f]{40}|[0-9a-f]{64}) blob (0|[1-9][0-9]*)$/;
  let cachedBytes = 0;

  function evict(limit: number): void {
    if (cachedBytes <= limit) return;
    for (const [key, entry] of cache) {
      if (cachedBytes <= limit) break;
      if (entry.bytes === undefined) continue;
      cachedBytes -= entry.bytes.length;
      cache.set(key, { ...entry, bytes: undefined });
    }
  }

  function updateEntry(key: string, entry: BlobCacheEntry): void {
    const previous = cache.get(key);
    if (previous?.bytes !== undefined) cachedBytes -= previous.bytes.length;
    if (entry.bytes !== undefined) {
      cachedBytes += entry.bytes.length;
      cache.delete(key);
    }
    cache.set(key, entry);
    evict(MAX_WORKTREE_SNAPSHOT_BYTES);
  }

  function release(ref: string, path: string): void {
    if (isSingleBlobPath(path)) return;
    const key = `${ref}:${path}`;
    const cached = cache.get(key);
    if (cached?.bytes === undefined) return;
    cachedBytes -= cached.bytes.length;
    cache.set(key, { ...cached, bytes: undefined });
  }

  async function singleRead(ref: string, path: string, maxBytes: number): Promise<Buffer> {
    const blob = `${ref}:${path}`;
    const sizeOutput = decodeWorktreeUtf8(await runGit(['cat-file', '-s', blob]));
    if (!sizeOutput.endsWith('\n')) throw new Error(CAPTURE_FAILED);
    const size = parseCount(sizeOutput.slice(0, -1));
    if (size > maxBytes) throw new WorktreeFileCaptureError('too_large');
    const bytes = await runGit(['cat-file', 'blob', blob], { maxOutputBytes: maxBytes });
    if (bytes.length !== size) throw new WorktreeFileCaptureError('inconsistent');
    return bytes;
  }

  function setChunkError(entries: BlobRequestItem[], error: Error): void {
    for (const entry of entries) {
      updateEntry(entry.key, { ...cache.get(entry.key), error });
    }
  }

  async function bisectCheck(entries: BlobRequestItem[]): Promise<void> {
    if (entries.length <= 1) {
      setChunkError(entries, new Error(CAPTURE_FAILED));
      return;
    }
    const half = Math.ceil(entries.length / 2);
    await checkChunk(entries.slice(0, half));
    await checkChunk(entries.slice(half));
  }

  async function checkChunk(entries: BlobRequestItem[]): Promise<void> {
    const stdin = entries.map(entry => `${entry.ref}:${entry.path}\n`).join('');
    let output: Buffer;
    try {
      output = await runGit(['cat-file', '--batch-check'], {
        stdin,
        maxOutputBytes: entries.reduce(
          (sum, entry) => sum + Buffer.byteLength(entry.ref) + Buffer.byteLength(entry.path) + 128,
          1024
        ),
      });
    } catch (error) {
      if (entries.length > 1) {
        await bisectCheck(entries);
        return;
      }
      setChunkError(entries, error instanceof Error ? error : new Error(CAPTURE_FAILED));
      return;
    }
    let text: string;
    try {
      text = decodeWorktreeUtf8(output);
    } catch {
      if (entries.length > 1) {
        await bisectCheck(entries);
        return;
      }
      setChunkError(entries, new Error(CAPTURE_FAILED));
      return;
    }
    if (!text.endsWith('\n')) {
      if (entries.length > 1) {
        await bisectCheck(entries);
        return;
      }
      setChunkError(entries, new Error(CAPTURE_FAILED));
      return;
    }
    const lines = text.slice(0, -1).split('\n');
    if (lines.length !== entries.length) {
      if (entries.length > 1) {
        await bisectCheck(entries);
        return;
      }
      setChunkError(entries, new Error(CAPTURE_FAILED));
      return;
    }
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const match = zeroHashRegex.exec(lines[index]);
      if (!match) {
        updateEntry(entry.key, { error: new Error(CAPTURE_FAILED) });
        continue;
      }
      const size = Number(match[3]);
      if (match[2] !== 'blob' || !Number.isSafeInteger(size)) {
        updateEntry(entry.key, { size, error: new Error(CAPTURE_FAILED) });
        continue;
      }
      updateEntry(entry.key, { oid: match[1], size });
    }
  }

  function isPendingRead(entry: { key: string; maxBytes: number }): boolean {
    const cached = cache.get(entry.key);
    return (
      cached !== undefined &&
      cached.bytes === undefined &&
      cached.error === undefined &&
      cached.oid !== undefined &&
      cached.size !== undefined &&
      cached.size <= entry.maxBytes
    );
  }

  async function loadChunk(entries: BlobRequestItem[]): Promise<void> {
    const active = entries.filter(isPendingRead);
    if (active.length === 0) return;
    if (active.length !== entries.length) return loadChunk(active);
    const expected = active.map(entry => ({ entry, cached: cache.get(entry.key) }));
    const totalBytes = expected.reduce((sum, item) => sum + (item.cached?.size ?? 0), 0);
    const stdin = active.map(entry => `${entry.ref}:${entry.path}\n`).join('');
    let output: Buffer;
    try {
      output = await runGit(['cat-file', '--batch'], {
        stdin,
        maxOutputBytes: totalBytes + active.length * 128 + 64,
      });
    } catch (error) {
      if (active.length > 1) {
        const half = Math.ceil(active.length / 2);
        await loadChunk(active.slice(0, half));
        await loadChunk(active.slice(half));
        return;
      }
      setChunkError(active, error instanceof Error ? error : new Error(CAPTURE_FAILED));
      return;
    }
    const staged: Array<{ key: string; bytes: Buffer }> = [];
    let offset = 0;
    let valid = true;
    for (const { entry, cached } of expected) {
      if (!cached) {
        valid = false;
        break;
      }
      const newline = output.indexOf(10, offset);
      if (newline < 0) {
        valid = false;
        break;
      }
      let header: string;
      try {
        header = decodeWorktreeUtf8(output.subarray(offset, newline));
      } catch {
        valid = false;
        break;
      }
      const match = batchHeaderRegex.exec(header);
      const size = cached.size ?? -1;
      if (!match || match[1] !== cached.oid || Number(match[2]) !== size) {
        valid = false;
        break;
      }
      const start = newline + 1;
      const end = start + size;
      if (end + 1 > output.length || output[end] !== 10) {
        valid = false;
        break;
      }
      staged.push({ key: entry.key, bytes: Buffer.from(output.subarray(start, end)) });
      offset = end + 1;
    }
    if (!valid || offset !== output.length) {
      if (active.length > 1) {
        const half = Math.ceil(active.length / 2);
        await loadChunk(active.slice(0, half));
        await loadChunk(active.slice(half));
        return;
      }
      setChunkError(active, new WorktreeFileCaptureError('inconsistent'));
      return;
    }
    for (const item of staged) {
      const current = cache.get(item.key);
      if (!current) continue;
      updateEntry(item.key, { ...current, bytes: item.bytes });
    }
  }

  async function prefetch(requests: Map<string, BlobRequest>): Promise<void> {
    const items: BlobRequestItem[] = [];
    for (const [key, request] of requests) {
      if (isSingleBlobPath(request.path)) continue;
      items.push({ key, ...request });
    }
    const checkItems = items.filter(item => {
      const cached = cache.get(item.key);
      return !cached || (cached.size === undefined && cached.error === undefined);
    });
    const checkChunks: BlobRequestItem[][] = [];
    let currentCheck: BlobRequestItem[] = [];
    let checkBytes = 0;
    for (const item of checkItems) {
      const size = Buffer.byteLength(item.ref) + Buffer.byteLength(item.path) + 2;
      if (
        currentCheck.length > 0 &&
        (currentCheck.length >= 256 || checkBytes + size > 32 * 1024)
      ) {
        checkChunks.push(currentCheck);
        currentCheck = [];
        checkBytes = 0;
      }
      currentCheck.push(item);
      checkBytes += size;
    }
    if (currentCheck.length > 0) checkChunks.push(currentCheck);
    for (const chunk of checkChunks) await checkChunk(chunk);

    const readItems = items.filter(item => {
      const cached = cache.get(item.key);
      return (
        cached !== undefined &&
        cached.error === undefined &&
        cached.oid !== undefined &&
        cached.size !== undefined &&
        cached.size <= item.maxBytes &&
        cached.bytes === undefined
      );
    });
    const readChunks: BlobRequestItem[][] = [];
    let currentRead: BlobRequestItem[] = [];
    let readBytes = 0;
    for (const item of readItems) {
      const size = cache.get(item.key)?.size ?? 0;
      if (
        currentRead.length > 0 &&
        (currentRead.length >= 64 || readBytes + size > 2 * 1024 * 1024)
      ) {
        readChunks.push(currentRead);
        currentRead = [];
        readBytes = 0;
      }
      currentRead.push(item);
      readBytes += size;
    }
    if (currentRead.length > 0) readChunks.push(currentRead);
    let loadedChunks = 0;
    for (const chunk of readChunks) {
      const chunkBytes = chunk.reduce((sum, item) => sum + (cache.get(item.key)?.size ?? 0), 0);
      if (loadedChunks > 0 && cachedBytes + chunkBytes > MAX_WORKTREE_SNAPSHOT_BYTES) break;
      await loadChunk(chunk);
      loadedChunks += 1;
    }
  }

  async function read(ref: string, path: string, maxBytes: number): Promise<Buffer> {
    if (isSingleBlobPath(path)) return singleRead(ref, path, maxBytes);
    const key = `${ref}:${path}`;
    let cached = cache.get(key);
    if (!cached || (cached.size === undefined && cached.error === undefined)) {
      await prefetch(new Map([[key, { ref, path, maxBytes }]]));
      cached = cache.get(key);
    }
    if (!cached) throw new Error(CAPTURE_FAILED);
    if (cached.error) throw cached.error;
    if (cached.size === undefined) throw new Error(CAPTURE_FAILED);
    if (cached.size > maxBytes) throw new WorktreeFileCaptureError('too_large');
    if (cached.bytes === undefined) {
      await prefetch(new Map([[key, { ref, path, maxBytes }]]));
      cached = cache.get(key);
      if (!cached) throw new Error(CAPTURE_FAILED);
      if (cached.error) throw cached.error;
      if (cached.bytes === undefined) throw new Error(CAPTURE_FAILED);
    }
    return cached.bytes;
  }

  return { prefetch, read, release };
}

type TrackedPatchTarget = {
  file: WorktreeChangesFile;
  identity: string;
  refs: string[];
};

function expectedDiffHeader(path: string): Buffer {
  return Buffer.from(`${DIFF_GIT_PREFIX}${gitPath('a/', path)} ${gitPath('b/', path)}\n`, 'utf8');
}

function splitPatchBlocks(region: Buffer): Buffer[] {
  const blocks: Buffer[] = [];
  let start = 0;
  while (start < region.length) {
    const next = region.indexOf(DIFF_GIT_BLOCK_BREAK, start + 1);
    const end = next < 0 ? region.length : next + 1;
    blocks.push(region.subarray(start, end));
    if (next < 0) break;
    start = next + 1;
  }
  return blocks;
}

async function processTrackedChunk(
  chunk: TrackedPatchTarget[],
  refs: string[],
  modes: Map<string, FileModes>,
  runGit: SnapshotGit,
  results: Map<string, { patch?: Buffer; error?: Error }>
): Promise<void> {
  const paths = chunk.map(target => target.file.path);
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
        ...refs,
        '--',
        ...paths,
      ],
      { maxOutputBytes: MAX_WORKTREE_FILE_BYTES + 64 * 1024 }
    );
  } catch (error) {
    if (chunk.length > 1) {
      const half = Math.ceil(chunk.length / 2);
      await processTrackedChunk(chunk.slice(0, half), refs, modes, runGit, results);
      await processTrackedChunk(chunk.slice(half), refs, modes, runGit, results);
      return;
    }
    const failure = error instanceof Error ? error : new Error(CAPTURE_FAILED);
    for (const target of chunk) results.set(target.identity, { error: failure });
    return;
  }
  if (output.length === 0) {
    if (chunk.length > 1) {
      const half = Math.ceil(chunk.length / 2);
      await processTrackedChunk(chunk.slice(0, half), refs, modes, runGit, results);
      await processTrackedChunk(chunk.slice(half), refs, modes, runGit, results);
      return;
    }
    results.set(chunk[0].identity, { error: new WorktreeFileCaptureError('inconsistent') });
    return;
  }
  const separator = output.indexOf('\0\0');
  const currentModes = new Map<string, FileModes>();
  let metadataFiles: WorktreeChangesFile[];
  if (separator < 0) {
    if (chunk.length > 1) {
      const half = Math.ceil(chunk.length / 2);
      await processTrackedChunk(chunk.slice(0, half), refs, modes, runGit, results);
      await processTrackedChunk(chunk.slice(half), refs, modes, runGit, results);
      return;
    }
    results.set(chunk[0].identity, { error: new WorktreeFileCaptureError('inconsistent') });
    return;
  }
  try {
    metadataFiles = parseWorktreeDiff(
      decodeWorktreeUtf8(output.subarray(0, separator + 1)),
      currentModes
    );
  } catch {
    if (chunk.length > 1) {
      const half = Math.ceil(chunk.length / 2);
      await processTrackedChunk(chunk.slice(0, half), refs, modes, runGit, results);
      await processTrackedChunk(chunk.slice(half), refs, modes, runGit, results);
      return;
    }
    results.set(chunk[0].identity, { error: new Error(CAPTURE_FAILED) });
    return;
  }

  const patchRegion = output.subarray(separator + 2);
  let splitMismatch =
    patchRegion.length > 0 &&
    !patchRegion.subarray(0, DIFF_GIT_PREFIX_BYTES.length).equals(DIFF_GIT_PREFIX_BYTES);
  const blocks = splitMismatch ? [] : splitPatchBlocks(patchRegion);
  if (!splitMismatch && blocks.length !== metadataFiles.length) splitMismatch = true;
  if (!splitMismatch) {
    for (let index = 0; index < blocks.length; index += 1) {
      const header = expectedDiffHeader(metadataFiles[index].path);
      const block = blocks[index];
      if (
        block.length < header.length ||
        !block.subarray(0, header.length).equals(header) ||
        block[block.length - 1] !== 10
      ) {
        splitMismatch = true;
        break;
      }
    }
  }
  if (splitMismatch) {
    if (chunk.length > 1) {
      const half = Math.ceil(chunk.length / 2);
      await processTrackedChunk(chunk.slice(0, half), refs, modes, runGit, results);
      await processTrackedChunk(chunk.slice(half), refs, modes, runGit, results);
      return;
    }
    results.set(chunk[0].identity, { error: new WorktreeFileCaptureError('inconsistent') });
    return;
  }

  const expectedByPath = new Map(chunk.map(target => [target.file.path, target]));
  const local = new Map<string, { patch?: Buffer; error?: Error }>();
  for (let index = 0; index < metadataFiles.length; index += 1) {
    const metadata = metadataFiles[index];
    const target = expectedByPath.get(metadata.path);
    if (!target || local.has(target.identity)) {
      splitMismatch = true;
      break;
    }
    const expected = target.file;
    const mode = modes.get(target.identity);
    const currentMode = currentModes.get(metadata.path);
    if (
      metadata.status !== expected.status ||
      metadata.additions !== expected.additions ||
      metadata.deletions !== expected.deletions ||
      metadata.binary !== expected.binary ||
      currentMode?.before !== mode?.before ||
      currentMode?.after !== mode?.after
    ) {
      local.set(target.identity, { error: new WorktreeFileCaptureError('inconsistent') });
      continue;
    }
    local.set(target.identity, { patch: blocks[index] });
  }
  if (splitMismatch) {
    if (chunk.length > 1) {
      const half = Math.ceil(chunk.length / 2);
      await processTrackedChunk(chunk.slice(0, half), refs, modes, runGit, results);
      await processTrackedChunk(chunk.slice(half), refs, modes, runGit, results);
      return;
    }
    results.set(chunk[0].identity, { error: new WorktreeFileCaptureError('inconsistent') });
    return;
  }
  for (const target of chunk) {
    const outcome = local.get(target.identity);
    results.set(
      target.identity,
      outcome ?? { error: new WorktreeFileCaptureError('inconsistent') }
    );
  }
}

const MAX_TRACKED_PATCH_CHUNK_FILES = 16;

function createTrackedPatchReader(
  targets: TrackedPatchTarget[],
  modes: Map<string, FileModes>,
  runGit: SnapshotGit
) {
  type Group = {
    refs: string[];
    chunks: TrackedPatchTarget[][];
    locations: Map<string, number>;
    activeIndex: number;
    active: Map<string, { patch?: Buffer; error?: Error }>;
  };
  const grouped = new Map<string, { refs: string[]; entries: TrackedPatchTarget[] }>();
  for (const target of targets) {
    const key = target.refs.join('\0');
    let group = grouped.get(key);
    if (!group) {
      group = { refs: target.refs, entries: [] };
      grouped.set(key, group);
    }
    group.entries.push(target);
  }
  const groups = new Map<string, Group>();
  const targetGroups = new Map<string, string>();
  for (const [key, group] of grouped) {
    const chunks: TrackedPatchTarget[][] = [];
    let current: TrackedPatchTarget[] = [];
    let pathBytes = 0;
    for (const target of group.entries) {
      const size = Buffer.byteLength(target.file.path) + 1;
      if (
        current.length > 0 &&
        (current.length >= MAX_TRACKED_PATCH_CHUNK_FILES || pathBytes + size > 32 * 1024)
      ) {
        chunks.push(current);
        current = [];
        pathBytes = 0;
      }
      current.push(target);
      pathBytes += size;
    }
    if (current.length > 0) chunks.push(current);
    const locations = new Map<string, number>();
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      for (const target of chunks[chunkIndex]) {
        locations.set(target.identity, chunkIndex);
        targetGroups.set(target.identity, key);
      }
    }
    groups.set(key, {
      refs: group.refs,
      chunks,
      locations,
      activeIndex: -1,
      active: new Map(),
    });
  }
  return {
    async take(identity: string): Promise<{ patch?: Buffer; error?: Error } | undefined> {
      const groupKey = targetGroups.get(identity);
      if (groupKey === undefined) return undefined;
      const group = groups.get(groupKey);
      if (!group) return undefined;
      const chunkIndex = group.locations.get(identity);
      if (chunkIndex === undefined) return undefined;
      if (group.activeIndex !== chunkIndex) {
        const active = new Map<string, { patch?: Buffer; error?: Error }>();
        await processTrackedChunk(group.chunks[chunkIndex], group.refs, modes, runGit, active);
        group.activeIndex = chunkIndex;
        group.active = active;
      }
      const result = group.active.get(identity);
      group.active.delete(identity);
      return result;
    },
  };
}

async function hashWorktreeContent(
  state: WorktreeFileState,
  remainingTime: () => number,
  algorithm: 'sha1' | 'sha256'
): Promise<string> {
  const size = state.stat?.size;
  if (size === undefined) throw new WorktreeFileCaptureError('unsupported');
  return withStableWorktreeFile(state, remainingTime, async handle => {
    const hash = createHash(algorithm);
    hash.update(`blob ${size}\0`);
    if (size > 0) {
      const buffer = Buffer.allocUnsafe(Math.min(size, 64 * 1024));
      let offset = 0;
      while (offset < size) {
        remainingTime();
        const { bytesRead } = await handle.read(
          buffer,
          0,
          Math.min(buffer.length, size - offset),
          offset
        );
        if (bytesRead === 0) throw new WorktreeFileCaptureError('inconsistent');
        hash.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
    }
    return hash.digest('hex');
  });
}

async function verifyWorktreeContentHash(
  state: WorktreeFileState,
  remainingTime: () => number,
  filePath: string,
  afterHash: string,
  runGit: SnapshotGit
): Promise<void> {
  const algorithm: 'sha1' | 'sha256' = afterHash.length === 64 ? 'sha256' : 'sha1';
  const actual = await hashWorktreeContent(state, remainingTime, algorithm);
  if (actual === afterHash) return;
  const actualGit = await withStableWorktreeFile(state, remainingTime, handle =>
    runGit(['hash-object', `--path=${filePath}`, '--stdin'], {
      stdinFd: handle.fd,
      maxOutputBytes: 65,
    })
  );
  if (decodeWorktreeUtf8(actualGit) !== `${afterHash}\n`) {
    throw new WorktreeFileCaptureError('inconsistent');
  }
}

async function collectSnapshotFiles({
  root,
  summary,
  modes,
  capturedUntracked,
  failedFiles,
  runGit,
  remainingTime,
  generated,
  captureContent = true,
  reservedBytes = 0,
}: {
  root: string;
  summary: SessionGitSummaryResult;
  modes: Map<string, FileModes>;
  capturedUntracked: Map<string, CapturedUntrackedFile>;
  failedFiles: Map<string, FileOmissionReason>;
  runGit: SnapshotGit;
  remainingTime: () => number;
  generated: ReadonlySet<string>;
  captureContent?: boolean;
  reservedBytes?: number;
}): Promise<WorktreeFileRecord[]> {
  const records = summary.files.map(file =>
    omittedRecord(summary.revision, file, 'budget_exhausted')
  );
  let totalBytes = encodedBytes({ summary, files: records }) + reservedBytes;
  const indices = new Map(records.map((record, index) => [worktreeFileIdentity(record), index]));
  const contentInputs = new Map<string, { state?: WorktreeFileState; bytes?: Buffer }>();
  let retainedContentBytes = 0;
  function clearContentBytes(input: { bytes?: Buffer } | undefined): void {
    if (input?.bytes === undefined) return;
    retainedContentBytes -= input.bytes.length;
    input.bytes = undefined;
  }
  function retainContentBytes(input: { bytes?: Buffer }, bytes: Buffer): void {
    if (
      bytes.length >= MAX_WORKTREE_CONTENT_BYTES ||
      retainedContentBytes + bytes.length > MAX_WORKTREE_SNAPSHOT_BYTES
    ) {
      clearContentBytes(input);
      return;
    }
    clearContentBytes(input);
    input.bytes = bytes;
    retainedContentBytes += bytes.length;
  }
  const blobReader = createBlobReader(runGit);
  const hashAlgorithm: 'sha1' | 'sha256' =
    summary.comparison.head.length === 64 ? 'sha256' : 'sha1';
  const hashLength = summary.comparison.head.length;

  async function patchFromBytes(
    path: string,
    bytes: Buffer,
    mode: number | undefined,
    deleted: boolean,
    original?: { bytes: Buffer; mode: number }
  ): Promise<Buffer> {
    const directory = await mkdtemp(join(tmpdir(), 'worktree-patch-'));
    try {
      const temporaryPath = original ? join(directory, 'b', path) : join(directory, path);
      await mkdir(dirname(temporaryPath), { recursive: true });
      await writeFile(temporaryPath, bytes, { mode });
      if (original) {
        const originalPath = join(directory, 'a', path);
        await mkdir(dirname(originalPath), { recursive: true });
        await writeFile(originalPath, original.bytes, { mode: original.mode });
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
          maxOutputBytes: MAX_WORKTREE_FILE_BYTES,
          allowDifferences: true,
          rawInput: true,
        }
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  function replace(record: WorktreeFileRecord): FileOmissionReason | undefined {
    const index = indices.get(worktreeFileIdentity(record));
    if (index === undefined) throw new Error(CAPTURE_FAILED);
    const bytes = encodedBytes(record);
    if (bytes > MAX_WORKTREE_FILE_BYTES) return 'too_large';
    const nextBytes = totalBytes - encodedBytes(records[index]) + bytes;
    if (nextBytes > MAX_WORKTREE_SNAPSHOT_BYTES) return 'budget_exhausted';
    records[index] = record;
    totalBytes = nextBytes;
    return undefined;
  }

  const ordered = [...summary.files].sort(
    (left, right) =>
      Number(generated.has(left.path)) - Number(generated.has(right.path)) ||
      (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  );

  const states = new Map<string, WorktreeFileState | undefined>();
  const preErrors = new Map<string, unknown>();
  for (const file of ordered) {
    const identity = worktreeFileIdentity(file);
    const committed = file.scope === 'against-base-branch';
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
      if (state) await verifyWorktreeFile(state);
      states.set(identity, state);
      const input: { state?: WorktreeFileState; bytes?: Buffer } = { state };
      contentInputs.set(identity, input);
      if (cached?.bytes) retainContentBytes(input, cached.bytes);
    } catch (error) {
      preErrors.set(identity, error);
    }
  }

  const trackedTargets: TrackedPatchTarget[] = [];
  for (const file of ordered) {
    const identity = worktreeFileIdentity(file);
    if (preErrors.has(identity)) continue;
    const committed = file.scope === 'against-base-branch';
    if (!(file.tracked && (committed || file.status !== 'deleted'))) continue;
    const beforeRef =
      file.scope === 'uncommitted' ? summary.comparison.head : summary.comparison.mergeBase;
    const refs = committed ? [summary.comparison.mergeBase, summary.comparison.head] : [beforeRef];
    trackedTargets.push({ file, identity, refs });
  }
  const trackedPatchReader = createTrackedPatchReader(trackedTargets, modes, runGit);

  const patchBlobNeeds = new Map<string, BlobRequest>();
  function addBlobNeed(
    requests: Map<string, BlobRequest>,
    ref: string,
    path: string,
    maxBytes: number
  ): void {
    const key = `${ref}:${path}`;
    const existing = requests.get(key);
    if (!existing || existing.maxBytes < maxBytes) {
      requests.set(key, { ref, path, maxBytes });
    }
  }
  for (const file of ordered) {
    const identity = worktreeFileIdentity(file);
    if (preErrors.has(identity)) continue;
    const committed = file.scope === 'against-base-branch';
    const beforeRef =
      file.scope === 'uncommitted' ? summary.comparison.head : summary.comparison.mergeBase;
    if (file.tracked && !committed && file.status === 'deleted') {
      addBlobNeed(patchBlobNeeds, beforeRef, file.path, MAX_WORKTREE_FILE_BYTES);
    }
    if (file.scope === undefined && !file.tracked && file.status === 'modified') {
      addBlobNeed(patchBlobNeeds, beforeRef, file.path, MAX_WORKTREE_FILE_BYTES);
    }
  }
  if (patchBlobNeeds.size > 0) await blobReader.prefetch(patchBlobNeeds);

  for (const file of ordered) {
    const identity = worktreeFileIdentity(file);
    const committed = file.scope === 'against-base-branch';
    const beforeRef =
      file.scope === 'uncommitted' ? summary.comparison.head : summary.comparison.mergeBase;
    try {
      const preError = preErrors.get(identity);
      if (preError !== undefined) throw preError;
      const mode = modes.get(identity);
      const state = states.get(identity);
      const input = contentInputs.get(identity) ?? { state };
      contentInputs.set(identity, input);
      let patchBytes: Buffer;
      if (file.tracked && (committed || file.status !== 'deleted')) {
        const result = await trackedPatchReader.take(identity);
        if (!result || result.error) {
          throw result?.error ?? new WorktreeFileCaptureError('inconsistent');
        }
        if (!result.patch) throw new WorktreeFileCaptureError('inconsistent');
        patchBytes = result.patch;
      } else {
        const deleted = file.status === 'deleted';
        const recreated = file.scope === undefined && !file.tracked && file.status === 'modified';
        if (recreated && (!mode || !['100644', '100755'].includes(mode.before))) {
          throw new WorktreeFileCaptureError('unsupported');
        }
        if (!state) throw new Error(CAPTURE_FAILED);
        const bytes = deleted
          ? await blobReader.read(beforeRef, file.path, MAX_WORKTREE_FILE_BYTES)
          : (input.bytes ??
            (await readWorktreeFile(state, MAX_WORKTREE_FILE_BYTES, remainingTime)));
        if (deleted || recreated) clearContentBytes(input);
        else if (input.bytes === undefined) retainContentBytes(input, bytes);
        if (isBinary(bytes)) throw new WorktreeFileCaptureError('binary');
        const newText = decodeWorktreeUtf8(bytes);
        if (
          file.countsComplete &&
          lineCount(bytes) !== (deleted ? file.deletions : file.additions)
        ) {
          throw new WorktreeFileCaptureError('inconsistent');
        }
        let original: PatchSide | undefined;
        let originalFile: { bytes: Buffer; mode: number } | undefined;
        if (recreated) {
          const originalBytes = await blobReader.read(
            beforeRef,
            file.path,
            MAX_WORKTREE_FILE_BYTES
          );
          if (isBinary(originalBytes)) throw new WorktreeFileCaptureError('binary');
          const originalMode = mode?.before === '100755' ? '100755' : '100644';
          original = {
            text: decodeWorktreeUtf8(originalBytes),
            mode: originalMode,
          };
          originalFile = {
            bytes: originalBytes,
            mode: originalMode === '100755' ? 0o755 : 0o644,
          };
        }
        const builtPatch = deleted
          ? buildUnifiedPatch({
              path: file.path,
              before: {
                text: newText,
                mode: mode?.before === '100755' ? '100755' : '100644',
              },
              hashAlgorithm,
              hashLength,
            })
          : buildUnifiedPatch({
              path: file.path,
              ...(original ? { before: original } : {}),
              after: { text: newText, mode: gitModeFromStat(state.stat?.mode) },
              hashAlgorithm,
              hashLength,
            });
        patchBytes =
          builtPatch ??
          (await patchFromBytes(
            file.path,
            bytes,
            deleted ? (mode?.before === '100755' ? 0o755 : 0o644) : state.stat?.mode,
            deleted,
            originalFile
          ));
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
          await verifyWorktreeContentHash(state, remainingTime, file.path, afterHash, runGit);
        } else if (file.additions !== 0 || file.deletions !== 0) {
          throw new WorktreeFileCaptureError('inconsistent');
        }
      }
      const failure = replace({
        ...omittedRecord(summary.revision, file, 'budget_exhausted'),
        diff: { status: 'available', patch },
      });
      if (failure) throw new WorktreeFileCaptureError(failure);
    } catch (error) {
      const reason = fileOmissionReason(error);
      replace(omittedRecord(summary.revision, file, reason));
      const input = contentInputs.get(identity);
      clearContentBytes(input);
      if (!['too_large', 'line_limit', 'budget_exhausted'].includes(reason)) {
        contentInputs.delete(identity);
      }
    } finally {
      if (!committed) capturedUntracked.delete(file.path);
      blobReader.release(beforeRef, file.path);
    }
  }

  if (captureContent) {
    const contentBlobNeeds = new Map<string, BlobRequest>();
    for (const file of ordered) {
      const identity = worktreeFileIdentity(file);
      const input = contentInputs.get(identity);
      if (!input) continue;
      if (file.status === 'deleted') {
        if (input.bytes === undefined) {
          const beforeRef =
            file.scope === 'uncommitted' ? summary.comparison.head : summary.comparison.mergeBase;
          addBlobNeed(contentBlobNeeds, beforeRef, file.path, MAX_WORKTREE_CONTENT_BYTES - 1);
        }
      } else if (file.scope === 'against-base-branch') {
        addBlobNeed(
          contentBlobNeeds,
          summary.comparison.head,
          file.path,
          MAX_WORKTREE_CONTENT_BYTES - 1
        );
      }
    }
    if (contentBlobNeeds.size > 0) await blobReader.prefetch(contentBlobNeeds);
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
      if (file.status === 'deleted') {
        const beforeRef =
          file.scope === 'uncommitted' ? summary.comparison.head : summary.comparison.mergeBase;
        bytes =
          input.bytes ??
          (await blobReader.read(beforeRef, file.path, MAX_WORKTREE_CONTENT_BYTES - 1));
      } else if (file.scope === 'against-base-branch') {
        bytes = await blobReader.read(
          summary.comparison.head,
          file.path,
          MAX_WORKTREE_CONTENT_BYTES - 1
        );
      } else {
        if (!input.state?.stat || input.state.stat.size >= MAX_WORKTREE_CONTENT_BYTES) {
          throw new WorktreeFileCaptureError('too_large');
        }
        bytes =
          input.bytes ??
          (await readWorktreeFile(input.state, MAX_WORKTREE_CONTENT_BYTES - 1, remainingTime));
      }
      if (input.state) await verifyWorktreeFile(input.state);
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
      clearContentBytes(input);
      blobReader.release(summary.comparison.head, file.path);
      blobReader.release(summary.comparison.mergeBase, file.path);
    }
  }
  return records;
}
