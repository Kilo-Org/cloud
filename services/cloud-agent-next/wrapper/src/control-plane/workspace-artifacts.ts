import { createHash } from 'node:crypto';
import { constants, type Dir, type Dirent } from 'node:fs';
import fsp, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  WORKSPACE_ARTIFACT_EXCLUDED_SEGMENTS,
  WORKSPACE_ARTIFACT_MAX_ACTIVE_RESERVATIONS,
  WORKSPACE_ARTIFACT_MAX_DEPTH,
  WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
  WORKSPACE_ARTIFACT_SCAN_INTERVAL_MS,
  validateWorkspaceArtifactPath,
  workspaceArtifactContentType,
} from '../../../src/shared/workspace-artifacts.js';
import type {
  SandboxTransferClient,
  SandboxTransferResult,
} from '../control/sandbox-transfer-client.js';

/** The one artifact root, outside every git worktree. */
export const WORKSPACE_ARTIFACT_ROOT = '/artifacts';
/** Persisted outside the root so the synchronizer never publishes its own state. */
export const WORKSPACE_ARTIFACT_STATE_PATH = '/var/lib/kilo/workspace-artifacts.json';

const STATE_VERSION = 1;
const MAX_FILE_BYTES = BigInt(WORKSPACE_ARTIFACT_MAX_FILE_BYTES);
const EXCLUDED_SEGMENTS = new Set<string>(WORKSPACE_ARTIFACT_EXCLUDED_SEGMENTS);
/** Bounds one scan so a folder flooded with entries cannot exhaust the wrapper. */
export const WORKSPACE_ARTIFACT_MAX_SCAN_ENTRIES = 5_000;
/**
 * Bounded parallel transfers. Kept strictly below the reservation cap so
 * abandoned attempts and retries still have reservation headroom.
 */
export const WORKSPACE_ARTIFACT_TRANSFER_CONCURRENCY = 4;
/** Small bounded pool for directory metadata work during one scan. */
export const WORKSPACE_ARTIFACT_SCAN_CONCURRENCY = 8;
const WORKSPACE_ARTIFACT_DIRECTORY_SCAN_CONCURRENCY = 4;
const READ_CHUNK_BYTES = 64 * 1024;
const OPEN_ARTIFACT_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const DEFAULT_STOP_BUDGET_MS = 10_000;

function isBackoffStatus(statusCode: number): boolean {
  return statusCode === 408 || statusCode === 429 || statusCode === 499 || statusCode >= 500;
}

export type WorkspaceArtifactDiagnosticSink = (message: string) => void;

export type WorkspaceArtifactSyncTimers = {
  setTimeout: (handler: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
};

export type WorkspaceArtifactSyncOptions = {
  root: string;
  statePath: string;
  allocationId: string;
  client: SandboxTransferClient;
  timers: WorkspaceArtifactSyncTimers;
  log: (message: string) => void;
  onDiagnostic: WorkspaceArtifactDiagnosticSink;
  scanIntervalMs?: number;
  stopBudgetMs?: number;
  transferConcurrency?: number;
};

export type WorkspaceArtifactSync = {
  start(): void;
  flush(budgetMs: number): Promise<void>;
  isFlushing(): boolean;
  stop(): Promise<void>;
};

type StateEntry = {
  size: number;
  mtimeNs: string;
  ctimeNs: string;
  inode: string;
  /** Last known content hash, used as the delete fence. */
  hash?: string;
  /** Set only after the current content reached storage. */
  publishedHash?: string;
};

type SyncState = {
  version: typeof STATE_VERSION;
  allocationId: string;
  files: Record<string, StateEntry>;
};

type Signature = { size: number; mtimeNs: string; ctimeNs: string; inode: string };

type ObservedFile = {
  relativePath: string;
  absolutePath: string;
  /** The path the opened descriptor must resolve to; rejects swapped parent directories. */
  canonicalPath: string;
  signature: Signature;
};

type OpenedArtifact = { status: 'opened'; handle: FileHandle } | { status: 'changed' };

type Stability = { signature: Signature; scans: number };

type TransferAction = 'done' | 'retry' | 'backoff' | 'halt' | 'pause';

type ScanKind = 'background' | 'flush';

type ActiveScan = {
  kind: ScanKind;
  controller: AbortController;
  promise: Promise<void>;
};

type Enumeration = {
  files: Map<string, ObservedFile>;
  /** Every name present at a tracked path, including skipped file-like entries. */
  present: Set<string>;
  /** Directories that could not be read; their descendants must not be deleted. */
  unreadableDirectories: Set<string>;
};

function emptyState(allocationId: string): SyncState {
  return { version: STATE_VERSION, allocationId, files: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseState(raw: string): SyncState | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (
    !isRecord(value) ||
    value.version !== STATE_VERSION ||
    typeof value.allocationId !== 'string' ||
    !isRecord(value.files)
  ) {
    return undefined;
  }
  const files: Record<string, StateEntry> = {};
  for (const [relativePath, entry] of Object.entries(value.files)) {
    if (!isRecord(entry)) return undefined;
    if (
      typeof entry.size !== 'number' ||
      !Number.isSafeInteger(entry.size) ||
      typeof entry.mtimeNs !== 'string' ||
      typeof entry.ctimeNs !== 'string' ||
      typeof entry.inode !== 'string'
    ) {
      return undefined;
    }
    if (entry.hash !== undefined && typeof entry.hash !== 'string') return undefined;
    if (entry.publishedHash !== undefined && typeof entry.publishedHash !== 'string') {
      return undefined;
    }
    files[relativePath] = {
      size: entry.size,
      mtimeNs: entry.mtimeNs,
      ctimeNs: entry.ctimeNs,
      inode: entry.inode,
      ...(entry.hash === undefined ? {} : { hash: entry.hash }),
      ...(entry.publishedHash === undefined ? {} : { publishedHash: entry.publishedHash }),
    };
  }
  return { version: STATE_VERSION, allocationId: value.allocationId, files };
}

function signatureOf(stat: {
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  ino: bigint;
}): Signature {
  return {
    size: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    inode: stat.ino.toString(),
  };
}

// The plan's baseline rule is size, mtime, or inode; ctime is recorded but not
// part of the publish decision.
function sameSignature(left: Signature, right: Signature): boolean {
  return left.size === right.size && left.mtimeNs === right.mtimeNs && left.inode === right.inode;
}

function isExcludedSegment(segment: string): boolean {
  return segment.startsWith('.') || EXCLUDED_SEGMENTS.has(segment);
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
  }
}

type DirentKind = 'symlink' | 'directory' | 'file' | 'special' | 'unknown';

function direntKind(entry: Dirent): DirentKind {
  if (entry.isSymbolicLink()) return 'symlink';
  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return 'file';
  if (entry.isFIFO() || entry.isSocket() || entry.isBlockDevice() || entry.isCharacterDevice()) {
    return 'special';
  }
  return 'unknown';
}

function createScanLimiter(limit: number): {
  acquire(signal: AbortSignal): Promise<void>;
  release(): void;
  run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T>;
} {
  let active = 0;
  const waiters = new Set<() => void>();
  const acquire = async (signal: AbortSignal): Promise<void> => {
    throwIfAborted(signal);
    if (active < limit) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        waiters.delete(wake);
        reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      };
      const wake = (): void => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      waiters.add(wake);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  };
  const release = (): void => {
    const next = waiters.values().next().value;
    if (next === undefined) {
      active -= 1;
      return;
    }
    waiters.delete(next);
    next();
  };
  return {
    acquire,
    release,
    async run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
      await acquire(signal);
      try {
        throwIfAborted(signal);
        return await work();
      } finally {
        release();
      }
    },
  };
}

/**
 * The agent chooses artifact names. Escape the characters that could forge a log
 * line or drive a terminal; every other message stays as it is.
 */
function printable(message: string): string {
  return message.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    character => `\\u{${character.codePointAt(0)?.toString(16)}}`
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function inUnreadableDirectory(
  relativePath: string,
  unreadableDirectories: ReadonlySet<string>
): boolean {
  for (const directory of unreadableDirectories) {
    if (relativePath === directory || relativePath.startsWith(`${directory}/`)) return true;
  }
  return false;
}

/**
 * Opens the enumerated file without following a symlink or blocking on a special
 * file, and proves the descriptor is the regular file that was enumerated at its
 * canonical location. The agent can swap entries at any time, so every later read
 * uses this descriptor and never the path.
 */
async function openArtifact(observed: ObservedFile): Promise<OpenedArtifact> {
  let handle: FileHandle;
  try {
    handle = await fsp.open(observed.absolutePath, OPEN_ARTIFACT_FLAGS);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') return { status: 'changed' };
    throw error;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || !sameSignature(signatureOf(stat), observed.signature)) {
      await handle.close();
      return { status: 'changed' };
    }
    const resolved = await fsp.readlink(`/proc/self/fd/${handle.fd}`);
    if (resolved !== observed.canonicalPath) {
      await handle.close();
      return { status: 'changed' };
    }
    return { status: 'opened', handle };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function* readRange(
  handle: FileHandle,
  size: number,
  signal: AbortSignal
): AsyncGenerator<Uint8Array> {
  let position = 0;
  while (position < size) {
    throwIfAborted(signal);
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, size - position));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) throw new Error('file shrank while reading');
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

async function hashHandle(handle: FileHandle, size: number, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of readRange(handle, size, signal)) hash.update(chunk);
  return hash.digest('hex');
}

function rangeBody(handle: FileHandle, size: number, signal: AbortSignal): ReadableStream {
  const chunks = readRange(handle, size, signal);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });
}

async function writeStateAtomic(statePath: string, state: SyncState): Promise<void> {
  const temporary = `${statePath}.${process.pid}.tmp`;
  await fsp.mkdir(path.dirname(statePath), { recursive: true, mode: 0o700 });
  await fsp.writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
  await fsp.rename(temporary, statePath);
}

function artifactObjectPath(relativePath: string, expectedHash?: string): string {
  const query = new URLSearchParams({ path: relativePath });
  if (expectedHash !== undefined) query.set('hash', expectedHash);
  return `objects?${query.toString()}`;
}

function resolveTransferConcurrency(value: number | undefined): number {
  const maxConcurrency = Math.max(1, WORKSPACE_ARTIFACT_MAX_ACTIVE_RESERVATIONS - 1);
  if (value === undefined || !Number.isFinite(value)) {
    return Math.min(WORKSPACE_ARTIFACT_TRANSFER_CONCURRENCY, maxConcurrency);
  }
  return Math.min(maxConcurrency, Math.max(1, Math.floor(value)));
}

export function createWorkspaceArtifactSync(
  options: WorkspaceArtifactSyncOptions
): WorkspaceArtifactSync {
  const log = (message: string): void => options.log(printable(message));
  const scanIntervalMs = options.scanIntervalMs ?? WORKSPACE_ARTIFACT_SCAN_INTERVAL_MS;
  const transferConcurrency = resolveTransferConcurrency(options.transferConcurrency);

  let state: SyncState = emptyState(options.allocationId);
  let baselinePending = true;
  let started = false;
  let stopped = false;
  let halted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeScan: ActiveScan | undefined;
  let scanQueue: Promise<void> = Promise.resolve();
  let flushPromise: Promise<void> | undefined;
  let flushing = false;
  let persistChain: Promise<void> = Promise.resolve();
  let stateVersion = 0;
  let persistedVersion = 0;
  let loaded: Promise<void> | undefined;
  let pausedGrant: string | undefined;
  let lastScanError: string | undefined;
  let transferHealthy = false;
  let batchPauseSeen = false;
  let batchStopped = false;
  const stability = new Map<string, Stability>();
  const missingScans = new Map<string, number>();
  const reportedSkips = new Map<string, string>();
  const reportedDeleteConflicts = new Map<string, string>();
  const skippedUntilChange = new Map<string, Signature>();
  const stopController = new AbortController();

  function diagnose(message: string): void {
    options.onDiagnostic(printable(message));
  }

  function reportSkip(
    relativePath: string,
    reason: string,
    signature?: Signature,
    untilChange = false
  ): void {
    if (untilChange && signature !== undefined) {
      skippedUntilChange.set(relativePath, signature);
    }
    const key = signature
      ? `${reason}:${signature.size}:${signature.mtimeNs}:${signature.inode}`
      : reason;
    if (reportedSkips.get(relativePath) === key) return;
    reportedSkips.set(relativePath, key);
    diagnose(`workspace artifact skipped: ${relativePath} (${reason})`);
  }

  function keepBookkeeping(relativePath: string, enumeration: Enumeration): boolean {
    return (
      enumeration.present.has(relativePath) ||
      enumeration.files.has(relativePath) ||
      inUnreadableDirectory(relativePath, enumeration.unreadableDirectories)
    );
  }

  function pruneBookkeeping(enumeration: Enumeration): void {
    for (const map of [stability, reportedSkips, skippedUntilChange]) {
      for (const relativePath of map.keys()) {
        if (!keepBookkeeping(relativePath, enumeration)) map.delete(relativePath);
      }
    }
  }

  function markStateDirty(): void {
    stateVersion += 1;
  }

  function flushState(): Promise<void> {
    if (stateVersion === persistedVersion) return persistChain;
    const version = stateVersion;
    const snapshot: SyncState = {
      version: state.version,
      allocationId: state.allocationId,
      files: { ...state.files },
    };
    persistChain = persistChain
      .then(() => writeStateAtomic(options.statePath, snapshot))
      .then(() => {
        if (version > persistedVersion) persistedVersion = version;
      })
      .catch(error => {
        log(`workspace artifact state write failed: ${messageOf(error)}`);
      });
    return persistChain;
  }

  async function loadState(): Promise<void> {
    let raw: string;
    try {
      raw = await fsp.readFile(options.statePath, 'utf8');
    } catch {
      state = emptyState(options.allocationId);
      baselinePending = true;
      log('workspace artifacts starting without prior state; baselining the folder');
      return;
    }
    const parsed = parseState(raw);
    if (parsed === undefined || parsed.allocationId !== options.allocationId) {
      state = emptyState(options.allocationId);
      baselinePending = true;
      log('workspace artifacts starting a new allocation; baselining the folder');
      return;
    }
    state = parsed;
    baselinePending = false;
  }

  function ensureLoaded(): Promise<void> {
    loaded ??= loadState();
    return loaded;
  }

  async function enumerate(signal: AbortSignal): Promise<Enumeration> {
    throwIfAborted(signal);
    const rootStat = await fsp.lstat(options.root, { bigint: true });
    if (!rootStat.isDirectory()) {
      throw new Error('artifact root is not a directory');
    }
    const canonicalRoot = await fsp.realpath(options.root);
    const files = new Map<string, ObservedFile>();
    const present = new Set<string>();
    const unreadableDirectories = new Set<string>();
    let seenEntries = 0;

    const scanController = new AbortController();
    const abortScan = (reason: unknown): void => scanController.abort(reason);
    const onExternalAbort = (): void => abortScan(signal.reason);
    if (signal.aborted) abortScan(signal.reason);
    else signal.addEventListener('abort', onExternalAbort, { once: true });
    const scanSignal = scanController.signal;
    const metadataLimiter = createScanLimiter(WORKSPACE_ARTIFACT_SCAN_CONCURRENCY);
    const directoryLimiter = createScanLimiter(WORKSPACE_ARTIFACT_DIRECTORY_SCAN_CONCURRENCY);
    const inFlight = new Set<Promise<void>>();
    let fatalError: unknown;
    const records: Array<{ key: readonly number[]; apply: () => void }> = [];

    function record(key: readonly number[], apply: () => void): void {
      records.push({ key, apply });
    }

    function compareKeys(left: readonly number[], right: readonly number[]): number {
      const shared = Math.min(left.length, right.length);
      for (let index = 0; index < shared; index += 1) {
        const difference = (left[index] ?? 0) - (right[index] ?? 0);
        if (difference !== 0) return difference;
      }
      return left.length - right.length;
    }

    function track(promise: Promise<void>): void {
      const tracked: Promise<void> = promise
        .catch(error => {
          if (fatalError === undefined && !scanSignal.aborted) {
            fatalError = error;
            abortScan(error);
          }
        })
        .finally(() => {
          inFlight.delete(tracked);
        });
      inFlight.add(tracked);
    }

    async function settleInFlight(): Promise<void> {
      while (inFlight.size > 0) {
        await Promise.all([...inFlight]);
      }
    }

    async function launchMetadata(task: () => Promise<void>): Promise<void> {
      await metadataLimiter.acquire(scanSignal);
      track(
        (async () => {
          try {
            throwIfAborted(scanSignal);
            await task();
          } finally {
            metadataLimiter.release();
          }
        })()
      );
    }

    async function walk(
      directory: string,
      prefix: string,
      depth: number,
      key: readonly number[]
    ): Promise<void> {
      await directoryLimiter.acquire(scanSignal);
      let handle: Dir | undefined;
      try {
        throwIfAborted(scanSignal);
        const unreadableKey = [...key, Number.MAX_SAFE_INTEGER];
        handle = await metadataLimiter
          .run(scanSignal, () => fsp.opendir(directory))
          .catch(error => {
            if (scanSignal.aborted) throwIfAborted(scanSignal);
            if (prefix.length === 0) throw error;
            record(unreadableKey, () => {
              unreadableDirectories.add(prefix);
              reportSkip(prefix, `unreadable:${messageOf(error)}`);
            });
            return undefined;
          });
        if (handle === undefined) return;
        const directoryHandle = handle;
        let entryIndex = 0;
        for (;;) {
          throwIfAborted(scanSignal);
          const entry = await metadataLimiter
            .run(scanSignal, () => directoryHandle.read())
            .catch(error => {
              if (scanSignal.aborted) throwIfAborted(scanSignal);
              if (prefix.length === 0) throw error;
              record(unreadableKey, () => {
                unreadableDirectories.add(prefix);
                reportSkip(prefix, `unreadable:${messageOf(error)}`);
              });
              return null;
            });
          if (entry === null) break;
          throwIfAborted(scanSignal);
          const entryKey = [...key, entryIndex];
          entryIndex += 1;
          seenEntries += 1;
          if (seenEntries > WORKSPACE_ARTIFACT_MAX_SCAN_ENTRIES) {
            throw new Error(
              `artifact folder has more than ${WORKSPACE_ARTIFACT_MAX_SCAN_ENTRIES} entries`
            );
          }
          if (isExcludedSegment(entry.name)) continue;
          const relativePath = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
          const absolutePath = path.join(directory, entry.name);
          const validation = validateWorkspaceArtifactPath(relativePath);
          if (!validation.ok) {
            if (validation.reason !== 'excluded_segment') {
              record(entryKey, () => {
                present.add(relativePath);
                reportSkip(relativePath, validation.reason);
              });
            }
            continue;
          }
          const kind = direntKind(entry);
          if (kind === 'symlink') {
            record(entryKey, () => {
              present.add(relativePath);
              reportSkip(relativePath, 'symlink');
            });
            continue;
          }
          if (kind === 'special') {
            record(entryKey, () => {
              present.add(relativePath);
              reportSkip(relativePath, 'special_file');
            });
            continue;
          }
          await launchMetadata(async () => {
            const stat = await fsp.lstat(absolutePath, { bigint: true }).catch(error => {
              if (scanSignal.aborted) throwIfAborted(scanSignal);
              record(entryKey, () => {
                present.add(relativePath);
                unreadableDirectories.add(relativePath);
                reportSkip(relativePath, `unreadable:${messageOf(error)}`);
              });
              return undefined;
            });
            if (stat === undefined) return;
            if (stat.isSymbolicLink()) {
              record(entryKey, () => {
                present.add(relativePath);
                reportSkip(relativePath, 'symlink');
              });
              return;
            }
            if (stat.isDirectory()) {
              if (depth + 1 < WORKSPACE_ARTIFACT_MAX_DEPTH) {
                track(walk(absolutePath, relativePath, depth + 1, entryKey));
              }
              return;
            }
            if (!stat.isFile()) {
              record(entryKey, () => {
                present.add(relativePath);
                reportSkip(relativePath, 'special_file');
              });
              return;
            }
            if (stat.size > MAX_FILE_BYTES) {
              record(entryKey, () => {
                present.add(relativePath);
                reportSkip(relativePath, 'file_too_large');
              });
              return;
            }
            record(entryKey, () => {
              present.add(relativePath);
              files.set(relativePath, {
                relativePath,
                absolutePath,
                canonicalPath: path.join(canonicalRoot, relativePath),
                signature: signatureOf(stat),
              });
            });
          });
        }
      } finally {
        if (handle !== undefined) await handle.close().catch(() => undefined);
        directoryLimiter.release();
      }
    }

    try {
      track(walk(options.root, '', 0, []));
      await settleInFlight();
      if (fatalError !== undefined) throw fatalError;
      throwIfAborted(signal);
      records.sort((left, right) => compareKeys(left.key, right.key));
      for (const record of records) record.apply();
      return { files, present, unreadableDirectories };
    } finally {
      signal.removeEventListener('abort', onExternalAbort);
      if (!scanSignal.aborted) abortScan(new Error('scan enumeration finished'));
      await settleInFlight();
    }
  }

  function pauseForAuth(relativePath: string, rejectedGrant: string | undefined): void {
    batchPauseSeen = true;
    const grant = rejectedGrant ?? options.client.currentGrant()?.grant;
    if (grant === undefined || pausedGrant === grant) return;
    pausedGrant = grant;
    diagnose(`workspace artifact transfer paused after rejection: ${relativePath}`);
  }

  function transferSucceeded(): void {
    if (batchStopped) return;
    transferHealthy = true;
    if (!batchPauseSeen) pausedGrant = undefined;
  }

  async function openObserved(
    observed: ObservedFile,
    signal: AbortSignal
  ): Promise<FileHandle | undefined> {
    let opened: OpenedArtifact;
    try {
      opened = await openArtifact(observed);
    } catch (error) {
      if (!signal.aborted && !stopped) {
        reportSkip(observed.relativePath, `unreadable:${messageOf(error)}`, observed.signature);
      }
      return undefined;
    }
    if (opened.status === 'changed') {
      log(`workspace artifact changed before reading: ${observed.relativePath}`);
      return undefined;
    }
    return opened.handle;
  }

  async function upload(observed: ObservedFile, signal: AbortSignal): Promise<TransferAction> {
    const handle = await openObserved(observed, signal);
    if (handle === undefined) return 'retry';
    try {
      return await uploadFrom(handle, observed, signal);
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async function uploadFrom(
    handle: FileHandle,
    observed: ObservedFile,
    signal: AbortSignal
  ): Promise<TransferAction> {
    const { relativePath, absolutePath, signature } = observed;
    const previous = state.files[relativePath];
    let contentHash: string;
    try {
      contentHash = await hashHandle(handle, signature.size, signal);
    } catch (error) {
      if (signal.aborted || stopped) return 'retry';
      reportSkip(relativePath, `unreadable:${messageOf(error)}`, signature);
      return 'retry';
    }
    throwIfAborted(signal);

    let afterHash: Signature;
    try {
      afterHash = signatureOf(await fsp.lstat(absolutePath, { bigint: true }));
    } catch {
      return 'retry';
    }
    if (!sameSignature(afterHash, signature)) {
      log(`workspace artifact changed while hashing: ${relativePath}`);
      return 'retry';
    }

    const lastKnownHash = previous?.publishedHash ?? previous?.hash;
    if (lastKnownHash !== undefined && lastKnownHash === contentHash) {
      state.files[relativePath] = {
        ...previous,
        ...signature,
        hash: contentHash,
      };
      skippedUntilChange.delete(relativePath);
      reportedSkips.delete(relativePath);
      markStateDirty();
      return 'done';
    }

    let outcome: SandboxTransferResult;
    try {
      outcome = await options.client.put(artifactObjectPath(relativePath), {
        body: () => rangeBody(handle, signature.size, signal),
        contentLength: signature.size,
        contentType: workspaceArtifactContentType(relativePath),
        sha256: contentHash,
        signal,
      });
    } catch (error) {
      if (signal.aborted || stopped) return 'retry';
      log(`workspace artifact upload failed: ${relativePath}: ${messageOf(error)}`);
      return 'retry';
    }
    if (outcome.status === 'unavailable') {
      log(`workspace artifact upload unavailable: ${relativePath}`);
      return 'backoff';
    }
    if (outcome.status === 'rejected') {
      if (outcome.statusCode === 409) {
        halt('stale allocation');
        return 'halt';
      }
      if (outcome.statusCode === 401) {
        pauseForAuth(relativePath, outcome.grant);
        return 'pause';
      }
      if (outcome.statusCode === 413) {
        reportSkip(relativePath, 'quota_exceeded', signature, true);
        return 'done';
      }
      if (outcome.statusCode === 400) {
        reportSkip(relativePath, 'invalid_path', signature, true);
        return 'done';
      }
      if (outcome.statusCode === 422) {
        reportSkip(relativePath, 'hash_mismatch', signature);
        return 'retry';
      }
      log(`workspace artifact upload rejected: ${relativePath} status=${outcome.statusCode}`);
      return isBackoffStatus(outcome.statusCode) ? 'backoff' : 'retry';
    }

    throwIfAborted(signal);
    let afterUpload: Signature;
    try {
      afterUpload = signatureOf(await fsp.lstat(absolutePath, { bigint: true }));
    } catch {
      return 'retry';
    }
    if (!sameSignature(afterUpload, signature)) {
      log(`workspace artifact changed during upload: ${relativePath}`);
      return 'retry';
    }
    state.files[relativePath] = {
      ...signature,
      hash: contentHash,
      publishedHash: contentHash,
    };
    skippedUntilChange.delete(relativePath);
    reportedSkips.delete(relativePath);
    reportedDeleteConflicts.delete(relativePath);
    transferSucceeded();
    markStateDirty();
    log(`workspace artifact published: ${relativePath}`);
    return 'done';
  }

  async function remove(
    relativePath: string,
    expectedHash: string,
    signal: AbortSignal
  ): Promise<TransferAction> {
    let outcome: SandboxTransferResult;
    try {
      outcome = await options.client.delete(artifactObjectPath(relativePath, expectedHash), {
        signal,
      });
    } catch (error) {
      if (signal.aborted || stopped) return 'retry';
      log(`workspace artifact delete failed: ${relativePath}: ${messageOf(error)}`);
      return 'retry';
    }
    if (outcome.status === 'unavailable') return 'backoff';
    if (outcome.status === 'rejected') {
      if (outcome.statusCode === 409) {
        halt('stale allocation');
        return 'halt';
      }
      if (outcome.statusCode === 401) {
        pauseForAuth(relativePath, outcome.grant);
        return 'pause';
      }
      log(`workspace artifact delete rejected: ${relativePath} status=${outcome.statusCode}`);
      return isBackoffStatus(outcome.statusCode) ? 'backoff' : 'retry';
    }
    transferSucceeded();
    const responseStatus =
      isRecord(outcome.body) && typeof outcome.body.status === 'string'
        ? outcome.body.status
        : undefined;
    if (responseStatus === 'deleted' || responseStatus === 'absent') {
      delete state.files[relativePath];
      missingScans.delete(relativePath);
      skippedUntilChange.delete(relativePath);
      reportedSkips.delete(relativePath);
      reportedDeleteConflicts.delete(relativePath);
      markStateDirty();
      log(`workspace artifact removed: ${relativePath}`);
      return 'done';
    }
    // The delete fence stays in place on a conflict or an unrecognized response
    // so a newer remote artifact is never adopted or removed, and a later scan
    // can reconcile once the conflict is resolved.
    const conflictKey = `${expectedHash}:${responseStatus ?? 'unrecognized_response'}`;
    if (reportedDeleteConflicts.get(relativePath) !== conflictKey) {
      reportedDeleteConflicts.set(relativePath, conflictKey);
      diagnose(
        `workspace artifact delete conflict: ${relativePath} (${responseStatus ?? 'unrecognized_response'})`
      );
    }
    return 'done';
  }

  function halt(reason: string): void {
    if (halted) return;
    halted = true;
    log(`workspace artifact synchronizer stopped: ${reason}`);
    diagnose(`workspace artifact synchronizer stopped: ${reason}`);
    clearScanTimer();
  }

  function clearScanTimer(): void {
    if (timer === undefined) return;
    options.timers.clearTimeout(timer);
    timer = undefined;
  }

  async function runTransferBatch<T>(
    items: readonly T[],
    scanSignal: AbortSignal,
    execute: (item: T, signal: AbortSignal) => Promise<TransferAction>
  ): Promise<'done' | 'stopped' | 'aborted'> {
    if (items.length === 0) return 'done';
    const batchController = new AbortController();
    const onAbort = (): void => batchController.abort(scanSignal.reason);
    if (scanSignal.aborted) batchController.abort(scanSignal.reason);
    else scanSignal.addEventListener('abort', onAbort, { once: true });
    batchPauseSeen = false;
    batchStopped = false;
    let stopped = false;
    let firstError: unknown;
    const stopBatch = (reason: string): void => {
      if (stopped) return;
      stopped = true;
      batchStopped = true;
      transferHealthy = false;
      batchController.abort(new Error(reason));
    };
    const runOne = async (item: T): Promise<TransferAction | undefined> => {
      if (batchController.signal.aborted) return undefined;
      try {
        const result = await execute(item, batchController.signal);
        if (result === 'halt' || result === 'pause' || result === 'backoff') {
          stopBatch(result);
        }
        return result;
      } catch (error) {
        if (batchController.signal.aborted) return undefined;
        if (firstError === undefined) firstError = error;
        stopBatch('error');
        return undefined;
      }
    };
    try {
      let nextIndex = 0;
      // Probe serially until a transfer actually succeeds so an unverified
      // transport never fans out parallel attempts.
      while (!transferHealthy && nextIndex < items.length) {
        await runOne(items[nextIndex]);
        nextIndex += 1;
        if (stopped || batchController.signal.aborted) {
          if (firstError !== undefined) throw firstError;
          return scanSignal.aborted ? 'aborted' : 'stopped';
        }
      }
      const worker = async (): Promise<void> => {
        for (;;) {
          if (batchController.signal.aborted) return;
          const index = nextIndex;
          if (index >= items.length) return;
          nextIndex += 1;
          await runOne(items[index]);
        }
      };
      const workerCount = Math.min(transferConcurrency, items.length - nextIndex);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (firstError !== undefined) throw firstError;
      if (batchController.signal.aborted) return scanSignal.aborted ? 'aborted' : 'stopped';
      return 'done';
    } finally {
      scanSignal.removeEventListener('abort', onAbort);
    }
  }

  async function baseline(observed: Map<string, ObservedFile>, signal: AbortSignal): Promise<void> {
    const entries = new Map<string, StateEntry>();
    const files = [...observed.values()];
    let nextIndex = 0;
    let stop = false;
    const worker = async (): Promise<void> => {
      while (!stop) {
        if (signal.aborted || stopped) {
          stop = true;
          return;
        }
        const index = nextIndex;
        if (index >= files.length) return;
        nextIndex += 1;
        const file = files[index];
        const handle = await openObserved(file, signal);
        if (handle === undefined) {
          if (signal.aborted || stopped) {
            stop = true;
            return;
          }
          continue;
        }
        let contentHash: string;
        try {
          contentHash = await hashHandle(handle, file.signature.size, signal);
        } catch (error) {
          if (signal.aborted || stopped) {
            stop = true;
            return;
          }
          reportSkip(file.relativePath, `unreadable:${messageOf(error)}`, file.signature);
          continue;
        } finally {
          await handle.close().catch(() => undefined);
        }
        if (signal.aborted || stopped) {
          stop = true;
          return;
        }
        let afterHash: Signature;
        try {
          afterHash = signatureOf(await fsp.lstat(file.absolutePath, { bigint: true }));
        } catch {
          continue;
        }
        if (!sameSignature(afterHash, file.signature)) {
          log(`workspace artifact changed while baselining: ${file.relativePath}`);
          continue;
        }
        entries.set(file.relativePath, { ...file.signature, hash: contentHash });
      }
    };
    const workerCount = Math.min(transferConcurrency, files.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (signal.aborted || stopped) return;
    for (const [relativePath, entry] of entries) state.files[relativePath] = entry;
    baselinePending = false;
    markStateDirty();
    log(`workspace artifacts baselined: ${Object.keys(state.files).length}`);
  }

  async function runScan(kind: ScanKind, signal: AbortSignal): Promise<void> {
    try {
      if (pausedGrant !== undefined) {
        if (options.client.currentGrant()?.grant === pausedGrant) return;
        pausedGrant = undefined;
      }

      let enumeration: Enumeration;
      try {
        enumeration = await enumerate(signal);
      } catch (error) {
        if (signal.aborted || stopped) return;
        stability.clear();
        missingScans.clear();
        const message = messageOf(error);
        if (lastScanError !== message) {
          lastScanError = message;
          diagnose(`workspace artifact scan failed: ${message}`);
        }
        return;
      }
      lastScanError = undefined;
      pruneBookkeeping(enumeration);

      if (baselinePending) {
        await baseline(enumeration.files, signal);
        return;
      }

      const uploads: ObservedFile[] = [];
      for (const file of enumeration.files.values()) {
        throwIfAborted(signal);
        const previous = state.files[file.relativePath];
        const skipped = skippedUntilChange.get(file.relativePath);
        if (skipped !== undefined) {
          if (sameSignature(skipped, file.signature)) continue;
          skippedUntilChange.delete(file.relativePath);
          reportedSkips.delete(file.relativePath);
        }

        if (previous !== undefined && sameSignature(previous, file.signature)) {
          stability.delete(file.relativePath);
          if (previous.hash !== undefined) continue;
        }

        const previousStability = stability.get(file.relativePath);
        const scans =
          previousStability !== undefined &&
          sameSignature(previousStability.signature, file.signature)
            ? previousStability.scans + 1
            : 1;
        stability.set(file.relativePath, { signature: file.signature, scans });
        if (scans < (kind === 'flush' ? 1 : 2)) continue;
        uploads.push(file);
      }

      if (uploads.length > 0) {
        const uploadResult = await runTransferBatch(uploads, signal, (file, transferSignal) => {
          stability.delete(file.relativePath);
          return upload(file, transferSignal);
        });
        if (uploadResult !== 'done') return;
      }

      const deletions: Array<{ relativePath: string; expectedHash: string }> = [];
      for (const [relativePath, entry] of Object.entries(state.files)) {
        if (
          enumeration.present.has(relativePath) ||
          inUnreadableDirectory(relativePath, enumeration.unreadableDirectories)
        ) {
          missingScans.delete(relativePath);
          continue;
        }
        if (entry.hash === undefined) continue;
        const validation = validateWorkspaceArtifactPath(relativePath);
        if (!validation.ok && validation.reason === 'excluded_segment') continue;
        const count = (missingScans.get(relativePath) ?? 0) + 1;
        missingScans.set(relativePath, count);
        if (count < 2) continue;
        deletions.push({ relativePath, expectedHash: entry.hash });
      }

      if (deletions.length > 0) {
        await runTransferBatch(deletions, signal, (deletion, transferSignal) =>
          remove(deletion.relativePath, deletion.expectedHash, transferSignal)
        );
      }
    } finally {
      await flushState();
    }
  }

  async function runExclusive(kind: ScanKind, signal: AbortSignal): Promise<void> {
    if (kind === 'flush' && activeScan?.kind === 'background') {
      activeScan.controller.abort(new Error('superseded by flush'));
    }
    const previous = scanQueue;
    const next = previous.then(async () => {
      if (stopped || halted || signal.aborted) return;
      const controller = new AbortController();
      const abort = (reason: unknown): void => controller.abort(reason);
      if (signal.aborted) abort(signal.reason);
      const onAbort = (): void => abort(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      const onStop = (): void => abort(stopController.signal.reason);
      if (stopController.signal.aborted) onStop();
      stopController.signal.addEventListener('abort', onStop, { once: true });
      const scan: ActiveScan = {
        kind,
        controller,
        promise: Promise.resolve(),
      };
      scan.promise = runScan(kind, controller.signal)
        .catch(error => {
          if (!controller.signal.aborted) {
            diagnose(`workspace artifact scan failed: ${messageOf(error)}`);
          }
        })
        .finally(() => {
          signal.removeEventListener('abort', onAbort);
          stopController.signal.removeEventListener('abort', onStop);
          if (activeScan === scan) activeScan = undefined;
        });
      activeScan = scan;
      await scan.promise;
    });
    scanQueue = next.catch(() => undefined);
    return next;
  }

  function schedule(): void {
    if (stopped || halted || timer !== undefined) return;
    timer = options.timers.setTimeout(() => {
      timer = undefined;
      void runBackgroundScan();
    }, scanIntervalMs);
  }

  async function runBackgroundScan(): Promise<void> {
    if (stopped || halted) return;
    try {
      await runExclusive('background', stopController.signal);
    } finally {
      if (!stopped && !halted) schedule();
    }
  }

  function start(): void {
    if (started || stopped || halted) return;
    started = true;
    void (async () => {
      await ensureLoaded();
      if (stopped || halted) return;
      await runBackgroundScan();
    })();
  }

  function flush(budgetMs: number): Promise<void> {
    if (stopped || halted) return Promise.resolve();
    if (flushPromise !== undefined) return flushPromise;
    const controller = new AbortController();
    const deadline = options.timers.setTimeout(
      () => controller.abort(new Error('workspace artifact flush budget expired')),
      Math.max(1, budgetMs)
    );
    flushing = true;
    flushPromise = ensureLoaded()
      .then(() => runExclusive('flush', controller.signal))
      .catch(error => {
        if (!controller.signal.aborted) {
          log(`workspace artifact flush failed: ${messageOf(error)}`);
        }
      })
      .finally(() => {
        options.timers.clearTimeout(deadline);
        flushing = false;
        flushPromise = undefined;
      });
    return flushPromise;
  }

  async function stop(): Promise<void> {
    stopped = true;
    clearScanTimer();
    stopController.abort(new Error('workspace artifact synchronizer stopped'));
    const settled = (async () => {
      await activeScan?.promise.catch(() => undefined);
      await scanQueue.catch(() => undefined);
      await flushPromise?.catch(() => undefined);
      await persistChain.catch(() => undefined);
    })();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<'expired'>(resolve => {
      deadline = options.timers.setTimeout(
        () => resolve('expired'),
        options.stopBudgetMs ?? DEFAULT_STOP_BUDGET_MS
      );
    });
    try {
      if ((await Promise.race([settled, expired])) === 'expired') {
        log('workspace artifact synchronizer stop budget expired; abandoning pending work');
      }
    } finally {
      if (deadline !== undefined) options.timers.clearTimeout(deadline);
    }
  }

  return {
    start,
    flush,
    isFlushing: () => flushing,
    stop,
  };
}
