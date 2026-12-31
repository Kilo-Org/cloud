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

/** The SFTP channel and local path a retry repeats the transfer with. */
export type TransferTarget = Readonly<{
  sftpId: string;
  /** The app-sandbox file an upload reads or a download writes. */
  localUri: string;
}>;

/**
 * All per-transfer state shares one entry: identity and display fields live on
 * `transfer`, the retry target stays alongside it, and `controller` exists only
 * while the transfer is active.
 */
export type TransferRecord = {
  transfer: SshTransfer;
  target: TransferTarget;
  controller: AbortController | null;
};

export const transfers = new Map<string, TransferRecord>();

const EMPTY_TRANSFERS: readonly SshTransfer[] = [];
const listeners = new Set<() => void>();
const sessionListeners = new Map<string, Set<() => void>>();
const sessionSnapshots = new Map<string, readonly SshTransfer[]>();
let snapshot: readonly SshTransfer[] = [];
let clearTransfersHook: (() => void) | null = null;

/** Lets the transfer store cancel pending coalesced progress before a wipe. */
export function setClearTransfersHook(hook: () => void): void {
  clearTransfersHook = hook;
}

function sameTransfers(
  previous: readonly SshTransfer[] | undefined,
  next: readonly SshTransfer[]
): boolean {
  if (previous === undefined || previous.length !== next.length) {
    return false;
  }
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index]) {
      return false;
    }
  }
  return true;
}

export function publishTransfers(): void {
  const next: SshTransfer[] = [];
  for (const record of transfers.values()) {
    next.push(record.transfer);
  }
  // eslint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed()
  snapshot = next.reverse();

  const nextBySession = new Map<string, SshTransfer[]>();
  for (const transfer of snapshot) {
    const rows = nextBySession.get(transfer.sessionId);
    if (rows === undefined) {
      nextBySession.set(transfer.sessionId, [transfer]);
    } else {
      rows.push(transfer);
    }
  }

  const changedSessions: string[] = [];
  for (const [sessionId, rows] of nextBySession) {
    if (!sameTransfers(sessionSnapshots.get(sessionId), rows)) {
      sessionSnapshots.set(sessionId, rows);
      changedSessions.push(sessionId);
    }
  }
  for (const sessionId of sessionSnapshots.keys()) {
    if (!nextBySession.has(sessionId)) {
      sessionSnapshots.delete(sessionId);
      changedSessions.push(sessionId);
    }
  }

  for (const listener of listeners) {
    listener();
  }
  for (const sessionId of changedSessions) {
    const sessionSet = sessionListeners.get(sessionId);
    if (sessionSet !== undefined) {
      for (const listener of sessionSet) {
        listener();
      }
    }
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

export function subscribeSessionTransfers(sessionId: string, listener: () => void): () => void {
  let sessionSet = sessionListeners.get(sessionId);
  if (sessionSet === undefined) {
    sessionSet = new Set();
    sessionListeners.set(sessionId, sessionSet);
  }
  sessionSet.add(listener);
  return () => {
    const current = sessionListeners.get(sessionId);
    if (current === undefined) {
      return;
    }
    current.delete(listener);
    if (current.size === 0) {
      sessionListeners.delete(sessionId);
    }
  };
}

/** That session's transfers, newest first; unchanged sessions keep their array identity. */
export function sessionTransfersSnapshot(sessionId: string): readonly SshTransfer[] {
  return sessionSnapshots.get(sessionId) ?? EMPTY_TRANSFERS;
}

/**
 * Aborts every active SFTP transfer and clears the transfer tray and retry
 * metadata at an account boundary.
 */
export function clearAllTransfers(): void {
  clearTransfersHook?.();
  for (const record of transfers.values()) {
    record.controller?.abort();
  }
  if (transfers.size === 0) {
    return;
  }
  transfers.clear();
  publishTransfers();
}
