import { type SshReconnectOutcome } from '@kilocode/app-shared/analytics';

import { trackSshConnectFailed, trackSshReconnect } from '../analytics';
import { type SshHost } from '../hosts';
import { attempt } from './attempt';
import { MAX_RECONNECT_ATTEMPTS, reconnectDelayMs } from './backoff';
import { releaseShell } from './connection';
import { clearTimer, type LiveSession, stillOpen } from './live';
import { setPhase } from './session-store';
import { isRetryableReason, type SshCloseReason } from './types';

type FailOptions = Readonly<{
  /** The host the failure came from, when it is not the target. */
  hop?: SshHost;
  /** Whether the ending is a connection attempt's outcome or an established session's. */
  origin?: 'connect' | 'session';
  /** Skip automatic reconnect scheduling (e.g. sign-out interrupted an attempt). */
  skipReconnect?: boolean;
  /**
   * Whether a key connection attempt supplied a passphrase. False only when
   * the key was sent without one, so a native prompt can be shown as first-time
   * rather than as a rejected passphrase.
   */
  passphraseAttempted?: boolean;
}>;

const failing = new WeakSet<LiveSession>();

/**
 * Applies the ending of an attempt: the sheets a reason can be answered with,
 * an automatic retry for a transport failure, and the closed state otherwise.
 */
export function fail(entry: LiveSession, reason: SshCloseReason, options: FailOptions = {}): void {
  if (!stillOpen(entry) || failing.has(entry)) {
    return;
  }
  failing.add(entry);
  try {
    clearTimer(entry);
    const origin = options.origin ?? 'connect';
    entry.attemptAbort?.abort();
    releaseShell(entry);
    entry.prompts = null;
    entry.hostKey = null;
    const failedHost = options.hop ?? entry.host;
    entry.connectAttemptId = null;
    entry.connectAttemptTarget = null;
    if (reason === 'AuthFailed' && failedHost.authMethod === 'password') {
      entry.passwords.delete(failedHost.id);
      entry.authHostId = failedHost.id;
      setPhase(entry, {
        kind: 'awaiting-password',
        failed: true,
        label: failedHost.id === entry.host.id ? null : failedHost.label,
      });
      finishReconnect(entry, 'requires_input');
      return;
    }
    if (reason === 'WrongPassphrase') {
      setPhase(entry, {
        kind: 'awaiting-passphrase',
        failed: options.passphraseAttempted !== false,
      });
      finishReconnect(entry, 'requires_input');
      return;
    }
    const retryable = isRetryableReason(reason);
    if (retryable && options.skipReconnect !== true && entry.attempt < MAX_RECONNECT_ATTEMPTS) {
      scheduleReconnect(entry, reason, origin);
      return;
    }
    setPhase(entry, { kind: 'closed', reason, retryable });
    if (origin === 'session' || entry.reconnecting) {
      finishReconnect(entry, 'failed');
      return;
    }
    trackSshConnectFailed(entry.host.authMethod, reason);
  } finally {
    failing.delete(entry);
  }
}

/** Ends the automatic retry sequence and reports it exactly once. */
export function finishReconnect(entry: LiveSession, outcome: SshReconnectOutcome): void {
  if (!entry.reconnecting) {
    return;
  }
  entry.reconnecting = false;
  trackSshReconnect(outcome);
}

function scheduleReconnect(
  entry: LiveSession,
  reason: SshCloseReason,
  origin: 'connect' | 'session'
): void {
  if (origin === 'session') {
    entry.reconnecting = true;
  }
  const next = entry.attempt + 1;
  setPhase(entry, { kind: 'reconnecting', attempt: next, reason });
  clearTimer(entry);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void attempt(entry);
  }, reconnectDelayMs(next));
}
