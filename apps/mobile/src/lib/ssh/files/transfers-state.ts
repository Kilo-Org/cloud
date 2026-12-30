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
let snapshot: readonly SshTransfer[] = EMPTY_TRANSFERS;
let clearTransfersHook: (() => void) | null = null;

/** Lets the transfer store cancel pending coalesced progress before a wipe. */
export function setClearTransfersHook(hook: () => void): void {
  clearTransfersHook = hook;
}

function sessionRows(sessionId: string): readonly SshTransfer[] {
  const rows: SshTransfer[] = [];
  for (const record of transfers.values()) {
    if (record.transfer.sessionId === sessionId) {
      rows.push(record.transfer);
    }
  }
  // eslint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed()
  return rows.reverse();
}

function sameRows(left: readonly SshTransfer[], right: readonly SshTransfer[]): boolean {
  return left.length === right.length && left.every((row, index) => row === right[index]);
}

function publishSession(sessionId: string): void {
  const previous = sessionSnapshots.get(sessionId) ?? EMPTY_TRANSFERS;
  const next = sessionRows(sessionId);
  if (sameRows(previous, next)) {
    return;
  }
  if (next.length === 0) {
    sessionSnapshots.delete(sessionId);
  } else {
    sessionSnapshots.set(sessionId, next);
  }
  const listenersForSession = sessionListeners.get(sessionId);
  if (listenersForSession === undefined) {
    return;
  }
  for (const listener of listenersForSession) {
    listener();
  }
}

function publishEverySession(): void {
  const sessionIds = new Set<string>(sessionListeners.keys());
  for (const sessionId of sessionSnapshots.keys()) {
    sessionIds.add(sessionId);
  }
  for (const record of transfers.values()) {
    sessionIds.add(record.transfer.sessionId);
  }
  for (const sessionId of sessionIds) {
    publishSession(sessionId);
  }
}

/**
 * Rebuilds the global snapshot and the affected per-session snapshots. Passing
 * a session scopes the per-session rebuild to that session; omitting it diffs
 * every session and preserves unchanged snapshot identities.
 */
export function publishTransfers(sessionId?: string): void {
  // eslint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed()
  snapshot = [...transfers.values()].map(record => record.transfer).reverse();
  if (sessionId === undefined) {
    publishEverySession();
  } else {
    publishSession(sessionId);
  }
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

/** The transfers one session's browser shows, newest first. */
export function transfersForSession(
  all: readonly SshTransfer[],
  sessionId: string
): readonly SshTransfer[] {
  return all.filter(transfer => transfer.sessionId === sessionId);
}

export function subscribeSessionTransfers(sessionId: string, listener: () => void): () => void {
  let listenersForSession = sessionListeners.get(sessionId);
  if (listenersForSession === undefined) {
    listenersForSession = new Set();
    sessionListeners.set(sessionId, listenersForSession);
  }
  listenersForSession.add(listener);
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

/** One session's rows, newest first; stable while that session's rows are unchanged. */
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
