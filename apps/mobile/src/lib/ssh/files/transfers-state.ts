import { type SshErrorCode } from '../../../../modules/kilo-ssh/src';

type TransferKind = 'upload' | 'download';

/**
 * A transfer ends in `done`, `failed` or `cancelled`; `active` is the only
 * state that still moves bytes. A failed transfer keeps the call that failed,
 * so Retry repeats exactly that call.
 */
type TransferStatus = 'active' | 'done' | 'failed' | 'cancelled';

export type SshTransfer = {
  readonly id: string;
  /** The session whose SFTP channel carries it. */
  readonly sessionId: string;
  readonly kind: TransferKind;
  /** The file name the row shows, without its directory. */
  readonly name: string;
  readonly remotePath: string;
  readonly bytes: number;
  /** The source's size, or null when it reported none. */
  readonly total: number | null;
  readonly status: TransferStatus;
  /** The core's failure category, or null for a local failure. */
  readonly code: SshErrorCode | null;
};

export type TransferCall = Readonly<{
  sessionId: string;
  kind: TransferKind;
  name: string;
  remotePath: string;
  sftpId: string;
  /** The app-sandbox file an upload reads or a download writes. */
  localUri: string;
}>;

type TransferJob = { controller: AbortController };

export const transfers = new Map<string, SshTransfer>();
export const jobs = new Map<string, TransferJob>();
export const calls = new Map<string, TransferCall>();

const listeners = new Set<() => void>();
let snapshot: readonly SshTransfer[] = [];
let clearTransfersHook: (() => void) | null = null;

/** Lets the transfer store cancel pending coalesced progress before a wipe. */
export function setClearTransfersHook(hook: () => void): void {
  clearTransfersHook = hook;
}

export function publishTransfers(): void {
  // eslint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed()
  snapshot = [...transfers.values()].reverse();
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeTransfers(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Newest first, so the tray shows what just happened at its top. */
export function transfersSnapshot(): readonly SshTransfer[] {
  return snapshot;
}

/**
 * Aborts every active SFTP transfer and clears the transfer tray and retry
 * metadata at an account boundary.
 */
export function clearAllTransfers(): void {
  clearTransfersHook?.();
  for (const job of jobs.values()) {
    job.controller.abort();
  }
  jobs.clear();
  calls.clear();
  if (transfers.size === 0) {
    return;
  }
  transfers.clear();
  publishTransfers();
}
