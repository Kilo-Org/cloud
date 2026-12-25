import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

import { hostTarget } from '../host-target';
import { type SshHost } from '../hosts';
import { newId } from '../id';
import { sshPackage } from '../native';
import { trackSshReconnect } from '../analytics';
import { handleForwardError, resetSessionForwards } from '../forwards-runtime';
import { forgetIdleNotify } from './idle-notify';
import { attempt } from './attempt';
import { fail } from './fail';
import {
  canProceedWithSessionWork,
  clearTimer,
  live,
  type LiveSession,
  openingNativeSessionIds,
  setPhase,
  stillOpen,
} from './live';
import {
  cancelPromptsQuietlySync,
  closeShellQuietlySync,
  disconnectQuietly,
  disconnectSequentially,
  rejectHostKeyQuietlySync,
} from './native-teardown';
import {
  clearCurrentSshSessionOwner,
  getActiveSshAccountUserId,
  recordSshSessionOwner,
} from './owner';
import {
  answerPrompts,
  handleDisconnect,
  handleHostKey,
  handlePrompts,
  respondToHostKey,
} from './server-requests';
import { dropSession, patchSession, sessionById, writeSession } from './session-store';
import { type SshHostKeyDecision } from './types';

/** Opens a session for `host` and starts connecting. Returns the screen's id. */
export function openSession(host: SshHost): string {
  const id = newId();
  if (isSignOutActive()) {
    return id;
  }
  const activeUserId = getActiveSshAccountUserId();
  if (activeUserId !== null) {
    void recordSshSessionOwner(activeUserId);
  }
  const entry: LiveSession = {
    id,
    authEpoch: currentAuthEpoch(),
    host,
    nativeSessionId: null,
    attempt: 0,
    reconnecting: false,
    timer: null,
    hostKey: null,
    prompts: null,
    passwords: new Map(),
    authHostId: null,
    jumpSessionIds: [],
    passphrase: null,
    connecting: false,
    attemptAbort: null,
    connectAttemptId: null,
  };
  live.set(id, entry);
  writeSession({
    id,
    hostId: host.id,
    label: host.label,
    target: hostTarget(host),
    startedAt: Date.now(),
    phase: { kind: 'connecting', attempt: 0 },
    shellId: null,
    nativeSessionId: null,
    pendingCommand: null,
  });
  void begin(entry);
  return id;
}

/** Ends a session and releases its native connection and shell. */
export async function closeSession(id: string): Promise<void> {
  const matchingOpeningIds = [...openingNativeSessionIds.entries()]
    .filter(([, opening]) => opening.appSessionId === id)
    .map(([nativeId]) => nativeId);
  // eslint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed()
  const openingIds = matchingOpeningIds.reverse();
  for (const nativeId of openingIds) {
    openingNativeSessionIds.delete(nativeId);
  }
  const entry = live.get(id);
  if (entry === undefined) {
    if (openingIds.length === 0) {
      return;
    }
    try {
      const ssh = await sshPackage();
      await disconnectSequentially(ssh, openingIds);
    } catch {
      // The connection already went away, or this build carries no module.
    }
    return;
  }
  const hostKeyRequestId = entry.hostKey?.requestId ?? null;
  const promptsRequestId = entry.prompts?.requestId ?? null;
  clearTimer(entry);
  entry.attemptAbort?.abort();
  entry.passwords.clear();
  entry.passphrase = null;
  entry.authHostId = null;
  entry.hostKey = null;
  entry.prompts = null;
  if (entry.reconnecting) {
    entry.reconnecting = false;
    trackSshReconnect('abandoned');
  }
  const shellId = sessionById(id)?.shellId ?? null;
  const nativeSessionId = entry.nativeSessionId;
  const jumps = entry.jumpSessionIds;
  live.delete(id);
  dropSession(id);
  forgetIdleNotify(id);
  if (live.size === 0) {
    void clearCurrentSshSessionOwner();
  }
  await resetSessionForwards(id);
  try {
    const ssh = await sshPackage();
    if (hostKeyRequestId !== null) {
      rejectHostKeyQuietlySync(ssh, hostKeyRequestId);
    }
    if (promptsRequestId !== null) {
      cancelPromptsQuietlySync(ssh, promptsRequestId);
    }
    if (shellId !== null) {
      closeShellQuietlySync(ssh, shellId);
    }
    if (nativeSessionId !== null) {
      await disconnectQuietly(ssh, nativeSessionId);
    }
    // eslint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed()
    await disconnectSequentially(ssh, [...jumps].reverse());
    await disconnectSequentially(ssh, openingIds);
  } catch {
    // The connection already went away, or this build carries no module: no
    // native resource is left to release.
  }
}

/** Starts a fresh attempt after the person asked for one. */
export function retrySession(id: string): void {
  const entry = live.get(id);
  if (entry === undefined || entry.connecting) {
    return;
  }
  entry.attempt = 0;
  entry.passwords.clear();
  entry.authHostId = null;
  entry.passphrase = null;
  void attempt(entry);
}

/** Retries every session waiting on a timer, now: the network is back. */
export function resumeSshSessions(): void {
  if (isSignOutActive()) {
    return;
  }
  for (const entry of live.values()) {
    if (
      stillOpen(entry) &&
      !entry.connecting &&
      sessionById(entry.id)?.phase.kind === 'reconnecting'
    ) {
      void attempt(entry);
    }
  }
}

/** Answers the host-key sheet of a session. */
export function decideHostKey(id: string, decision: SshHostKeyDecision): void {
  const entry = live.get(id);
  const pending = entry?.hostKey ?? null;
  if (entry === undefined || pending === null) {
    return;
  }
  entry.hostKey = null;
  respondToHostKey(entry, pending, canProceedWithSessionWork(entry) ? decision : 'cancel');
}

/** Supplies the password the connection is waiting on, for the host that asked. */
export function submitPassword(id: string, password: string): void {
  const entry = live.get(id);
  const hostId = entry?.authHostId ?? null;
  if (entry === undefined || hostId === null || !canProceedWithSessionWork(entry)) {
    return;
  }
  entry.passwords.set(hostId, password);
  void attempt(entry);
}

/** Supplies the passphrase the connection's key is waiting on. */
export function submitPassphrase(id: string, passphrase: string): void {
  const entry = live.get(id);
  if (entry === undefined || !canProceedWithSessionWork(entry)) {
    return;
  }
  entry.passphrase = passphrase;
  void attempt(entry);
}

/** Answers one keyboard-interactive round; `null` cancels authentication. */
export function submitPrompts(id: string, answers: string[] | null): void {
  const entry = live.get(id);
  const pending = entry?.prompts ?? null;
  if (entry === undefined || pending === null) {
    return;
  }
  entry.prompts = null;
  if (!canProceedWithSessionWork(entry)) {
    answerPrompts(pending.requestId, null);
    return;
  }
  setPhase(entry, { kind: 'connecting', attempt: entry.attempt });
  answerPrompts(pending.requestId, answers);
}

/** Marks the tmux attach as typed, so the terminal types it once. */
export function consumePendingCommand(id: string, command: string): void {
  const session = sessionById(id);
  if (session?.pendingCommand === command) {
    patchSession(id, { pendingCommand: null });
  }
}

/**
 * The native shell ended. A remote exit (`error` null) closes the session; a
 * failure closes the channel under it, which is one of the transport reasons a
 * reconnect clears.
 */
export function endShell(id: string, error: string | null): void {
  const entry = live.get(id);
  const shellId = sessionById(id)?.shellId ?? null;
  if (entry === undefined || shellId === null) {
    return;
  }
  patchSession(id, { shellId: null, pendingCommand: null });
  fail(entry, error === null || error.length === 0 ? 'user' : 'ChannelClosed', {
    origin: 'session',
  });
}

async function begin(entry: LiveSession): Promise<void> {
  try {
    await ensureListening();
  } catch {
    fail(entry, 'unavailable');
    return;
  }
  await attempt(entry);
}

/**
 * Registers the core's listeners for this runtime. Adoption runs it first: a
 * session taken over from the native registry needs somewhere for its later
 * disconnects, host keys and forward failures to land.
 */
export function ensureSshEvents(): Promise<void> {
  return ensureListening();
}

let listening: Promise<void> | null = null;

/**
 * The core reports host keys, prompts and disconnects through one set of
 * listeners, so they are added once for the process and every session reads
 * them. A build without the native module rejects, and every session then
 * closes as unavailable.
 */
function ensureListening(): Promise<void> {
  listening ??= subscribeToSshEvents();
  return listening;
}

async function subscribeToSshEvents(): Promise<void> {
  const ssh = await sshPackage();
  ssh.addSshListener('onHostKey', handleHostKey);
  ssh.addSshListener('onKeyboardInteractive', handlePrompts);
  ssh.addSshListener('onDisconnect', handleDisconnect);
  ssh.addSshListener('onForwardError', notice => {
    void handleForwardError(notice.sessionId);
  });
}
