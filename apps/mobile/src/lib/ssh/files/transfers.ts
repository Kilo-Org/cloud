import { type SshErrorCode } from '../../../../modules/kilo-ssh/src';
import { Directory, File, Paths } from 'expo-file-system';

import { getSafeCacheFilename } from '@/lib/share-remote-file';

import { trackSshSftpTransfer } from '../analytics';
import { nativeErrorCode, sshPackage } from '../native';
import { SSH_FILES_CACHE_DIRECTORY } from './cache-cleanup';
import {
  calls,
  jobs,
  publishTransfers,
  setClearTransfersHook,
  type SshTransfer,
  subscribeTransfers,
  type TransferCall,
  transfers,
  transfersSnapshot,
} from './transfers-state';

export { type SshTransfer, subscribeTransfers, transfersSnapshot };

const MAX_FINISHED = 20;
/** Leading+trailing window for coalescing native SFTP progress callbacks. */
export const PROGRESS_COALESCE_MS = 50;

type TransferPatch = Partial<Omit<SshTransfer, 'id'>>;

const pendingProgress = new Map<string, TransferPatch>();
const progressTimers = new Map<string, ReturnType<typeof setTimeout>>();

function cancelPendingProgress(): void {
  for (const timer of progressTimers.values()) {
    clearTimeout(timer);
  }
  progressTimers.clear();
  pendingProgress.clear();
}

setClearTransfersHook(cancelPendingProgress);

let counter = 0;

/** The cache file an upload of `name` reads from or a download of it writes to. */
function transferLocalUri(id: string, name: string): string {
  const directory = new Directory(Paths.cache, SSH_FILES_CACHE_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  return new File(directory, getSafeCacheFilename({ id, filename: name })).uri;
}

export function startUpload(
  input: Readonly<{
    sessionId: string;
    sftpId: string;
    localUri: string;
    remotePath: string;
    name: string;
  }>
): string {
  const id = nextId();
  const call: TransferCall = { ...input, kind: 'upload', localUri: input.localUri };
  run(id, call);
  return id;
}

export function startDownload(
  input: Readonly<{ sessionId: string; sftpId: string; remotePath: string; name: string }>
): string {
  const id = nextId();
  const localUri = transferLocalUri(id, input.name);
  run(id, { ...input, kind: 'download', localUri });
  return id;
}

function nextId(): string {
  counter += 1;
  return `transfer-${Date.now()}-${counter}`;
}

function run(id: string, call: TransferCall): void {
  const controller = new AbortController();
  jobs.set(id, { controller });
  calls.set(id, call);
  transfers.set(id, {
    id,
    sessionId: call.sessionId,
    kind: call.kind,
    name: call.name,
    remotePath: call.remotePath,
    bytes: 0,
    total: null,
    status: 'active',
    code: null,
  });
  publishTransfers();
  void perform(id, call, controller);
}

async function perform(id: string, call: TransferCall, controller: AbortController): Promise<void> {
  try {
    const ssh = await sshPackage();
    const onProgress = (progress: { transferred: number; total: number | null }): void => {
      updateProgress(id, { bytes: progress.transferred, total: progress.total });
    };
    const options = { onProgress, signal: controller.signal };
    const localUri = call.localUri;
    if (call.kind === 'upload') {
      await ssh.upload(call.sftpId, localUri, call.remotePath, options);
    } else {
      removeStale(localUri);
      await ssh.download(call.sftpId, call.remotePath, localUri, options);
    }
    jobs.delete(id);
    update(id, { status: 'done' });
    trackSshSftpTransfer(call.kind, 'completed', null);
  } catch (error) {
    jobs.delete(id);
    if (controller.signal.aborted) {
      update(id, { status: 'cancelled' });
      trackSshSftpTransfer(call.kind, 'cancelled', null);
      return;
    }
    const code = errorCodeOf(error);
    update(id, { status: 'failed', code });
    trackSshSftpTransfer(call.kind, 'failed', code);
  }
}

/** A retried download writes a file the failed attempt may have left partial. */
function removeStale(localUri: string): void {
  const file = new File(localUri);
  if (file.exists) {
    file.delete();
  }
}

function errorCodeOf(error: unknown): SshErrorCode | null {
  const code = nativeErrorCode(error);
  return code === null ? null : (code as SshErrorCode);
}

function updateProgress(id: string, patch: TransferPatch): void {
  const current = transfers.get(id);
  if (current?.status !== 'active') {
    return;
  }
  if (progressTimers.has(id)) {
    pendingProgress.set(id, { ...pendingProgress.get(id), ...patch });
    return;
  }
  if (!progressChanged(current, patch)) {
    return;
  }
  transfers.set(id, { ...current, ...patch });
  publishTransfers();
  progressTimers.set(
    id,
    setTimeout(() => {
      flushProgress(id);
    }, PROGRESS_COALESCE_MS)
  );
}

function progressChanged(transfer: SshTransfer, patch: TransferPatch): boolean {
  return (
    (patch.bytes !== undefined && patch.bytes !== transfer.bytes) ||
    (patch.total !== undefined && patch.total !== transfer.total)
  );
}

function flushProgress(id: string): void {
  const timer = progressTimers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    progressTimers.delete(id);
  }
  const patch = pendingProgress.get(id);
  pendingProgress.delete(id);
  if (patch === undefined) {
    return;
  }
  const current = transfers.get(id);
  if (current?.status !== 'active') {
    return;
  }
  if (!progressChanged(current, patch)) {
    return;
  }
  transfers.set(id, { ...current, ...patch });
  publishTransfers();
}

function takePendingProgress(id: string): TransferPatch | undefined {
  const timer = progressTimers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    progressTimers.delete(id);
  }
  const patch = pendingProgress.get(id);
  pendingProgress.delete(id);
  return patch;
}

function update(id: string, patch: TransferPatch): void {
  const current = transfers.get(id);
  if (current === undefined) {
    return;
  }
  const terminal = patch.status !== undefined && patch.status !== 'active';
  if (!terminal) {
    transfers.set(id, { ...current, ...patch });
    publishTransfers();
    return;
  }
  const pending = takePendingProgress(id);
  let next =
    pending === undefined ? { ...current, ...patch } : { ...current, ...pending, ...patch };
  if (next.status === 'done' && patch.bytes === undefined) {
    next = { ...next, bytes: next.total ?? next.bytes };
  }
  transfers.set(id, next);
  prune();
  publishTransfers();
}

/** Finished rows are kept for review, up to a bound; active ones are never dropped. */
function prune(): void {
  const finished = [...transfers.values()].filter(transfer => transfer.status !== 'active');
  if (finished.length <= MAX_FINISHED) {
    return;
  }
  const oldest = finished.slice(0, finished.length - MAX_FINISHED);
  for (const transfer of oldest) {
    transfers.delete(transfer.id);
    calls.delete(transfer.id);
  }
}

/** Cancels the transfer and marks it cancelled: the core rejects with `Cancelled`. */
export function cancelTransfer(id: string): void {
  jobs.get(id)?.controller.abort();
}

/** Repeats the call that failed, in place, under the same row. */
export function retryTransfer(id: string, sftpId?: string): void {
  const previous = calls.get(id);
  if (previous === undefined || transfers.get(id)?.status === 'active') {
    return;
  }
  run(id, sftpId === undefined ? previous : { ...previous, sftpId });
}

export function clearFinishedTransfers(): void {
  let changed = false;
  for (const [id, transfer] of transfers) {
    if (transfer.status !== 'active') {
      transfers.delete(id);
      calls.delete(id);
      changed = true;
    }
  }
  if (changed) {
    publishTransfers();
  }
}

/** The transfers one session's browser shows, newest first. */
export function transfersForSession(
  all: readonly SshTransfer[],
  sessionId: string
): readonly SshTransfer[] {
  return all.filter(transfer => transfer.sessionId === sessionId);
}

/**
 * Dev fixtures only: rows the design gate photographs without a server behind
 * them. Never called from app code.
 */
export function insertFixtureTransfers(sessionId: string): void {
  const fixture = [
    {
      name: 'backup.tar.gz',
      kind: 'download' as const,
      status: 'active' as const,
      bytes: 42_000_000,
      total: 120_000_000,
      code: null,
    },
    {
      name: 'deploy.log',
      kind: 'upload' as const,
      status: 'failed' as const,
      bytes: 0,
      total: null,
      code: 'PermissionDenied' as const,
    },
    {
      name: 'notes.txt',
      kind: 'download' as const,
      status: 'done' as const,
      bytes: 918,
      total: 918,
      code: null,
    },
  ];
  for (const [index, row] of fixture.entries()) {
    const id = `fixture-transfer-${index}`;
    transfers.set(id, {
      id,
      sessionId,
      kind: row.kind,
      name: row.name,
      remotePath: `/home/user/${row.name}`,
      bytes: row.bytes,
      total: row.total,
      status: row.status,
      code: row.code,
    });
  }
  publishTransfers();
}

/** The cache file a finished download landed at, or null when none did. */
export function downloadedFileUri(transfer: SshTransfer): string | null {
  if (transfer.kind !== 'download' || transfer.status !== 'done') {
    return null;
  }
  return transferLocalUri(transfer.id, transfer.name);
}
