/* eslint-disable max-lines -- one module owns the attempt lifecycle, hop-chain auth, and interruption handling. */
import { SSH_ERROR_CODES } from '../../../../modules/kilo-ssh/src/ReactNativeSsh.types';
import type * as SshPackage from '../../../../modules/kilo-ssh/src';

import { i18n } from '@/i18n';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

import { trackSshConnectSucceeded, trackSshReconnect } from '../analytics';
import { type SshDatabase } from '../database';
import { listForwardsForHost } from '../forwards';
import { autoStartForwards } from '../forwards-runtime';
import { hostTarget } from '../host-target';
import { getHost, type SshHost, updateHost } from '../hosts';
import { getKey } from '../keys';
import { nativeErrorCode, sshPackage } from '../native';
import { newId } from '../id';
import { hasControlChars, quoteShellArg } from '../shell-quote';
import { sshDatabase } from '../store';
import { requireKeyAccess, waitForForeground } from './biometric';
import { disconnectAll } from './connection';
import { fail, finishReconnect } from './fail';
import {
  canProceedWithSessionWork,
  clearTimer,
  type LiveSession,
  openingNativeSessionIds,
  setPhase,
  stillOpen,
} from './live';
import { closeShellQuietlySync, trackInFlightConnect, waitForSshClear } from './native-teardown';
import { passwordFor } from './password';
import { patchSession, sessionById } from './session-store';
import { type SshCloseReason } from './types';

const TERMINAL_TYPE = 'xterm-256color';
const DEFAULT_TMUX_SESSION = 'kilo';

type ChainOpening = Readonly<{
  entry: LiveSession;
  db: SshDatabase;
  ssh: typeof SshPackage;
  /** The hop sessions this attempt already opened, outermost first. */
  opened: string[];
}>;

type AuthResult =
  | { readonly kind: 'auth'; readonly auth: SshPackage.SshAuth }
  | { readonly kind: 'interrupted' }
  | { readonly kind: 'cancelled' };

/**
 * Whether authenticating `host` sends a credential stored with the host rather
 * than one typed for this session: a stored key, or a saved password without an
 * in-session override.
 */
function usesStoredCredential(entry: LiveSession, host: SshHost): boolean {
  if (host.authMethod === 'key') {
    return true;
  }
  return host.authMethod === 'password' && host.password !== null && !entry.passwords.has(host.id);
}

function forgetOpeningIds(opened: readonly string[]): void {
  for (const id of opened) {
    openingNativeSessionIds.delete(id);
  }
}

function failIfInterrupted(entry: LiveSession, interrupted = false): void {
  if (stillOpen(entry) && (interrupted || isSignOutActive())) {
    fail(entry, 'disconnected', { skipReconnect: true });
  }
}

async function abandonOpened(entry: LiveSession, opened: readonly string[]): Promise<void> {
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  forgetOpeningIds(opened);
  patchSession(entry.id, { nativeSessionId: null });
  await disconnectAll(opened);
}

/**
 * Opens the hop chain outermost-first, each hop reaching the next through the
 * one before it. Returns false when the chain stopped short.
 */
async function openChain(
  opening: ChainOpening,
  hops: readonly SshHost[],
  via: string | null
): Promise<boolean> {
  const { entry, db, ssh, opened } = opening;
  const hop = hops[0];
  if (hop === undefined) {
    return true;
  }
  const result = await authFor(entry, db, hop);
  if (result.kind !== 'auth') {
    await abandonOpened(entry, opened);
    failIfInterrupted(entry, result.kind === 'interrupted');
    return false;
  }
  const { auth } = result;
  entry.connectAttemptId = newId();
  entry.connectAttemptTarget = hostTarget(hop);
  const options: SshPackage.ConnectOptions = {
    // Only the session the person opened carries its row's id: a jump hop's
    // connection has no screen of its own, so a reload must not adopt it.
    appSessionId: hops.length === 1 ? entry.id : '',
    attemptId: entry.connectAttemptId,
    host: hop.hostname,
    port: hop.port,
    username: hop.username,
    auth,
  };
  try {
    const nativeSessionId = await trackInFlightConnect(
      via === null ? ssh.connect(options) : ssh.connectVia(via, options)
    );
    entry.connectAttemptId = null;
    entry.connectAttemptTarget = null;
    opened.push(nativeSessionId);
    openingNativeSessionIds.set(nativeSessionId, {
      appSessionId: entry.id,
      authEpoch: entry.authEpoch,
    });
    if (!canProceedWithSessionWork(entry)) {
      const interrupted = isSignOutActive();
      await abandonOpened(entry, opened);
      failIfInterrupted(entry, interrupted);
      return false;
    }
    return await openChain(opening, hops.slice(1), nativeSessionId);
  } catch (error) {
    await abandonOpened(entry, opened);
    fail(entry, reasonOf(error), { hop });
    return false;
  }
}

/**
 * Opens the hop chain, then the shell, and then the terminal the screen renders.
 * A host with a jump host reaches its target through `connectVia`, one session
 * per hop. Every ending goes through {@link fail}, which decides whether the
 * session retries, asks for an answer, or closes.
 */
export async function attempt(entry: LiveSession): Promise<void> {
  if (!canProceedWithSessionWork(entry)) {
    failIfInterrupted(entry);
    return;
  }
  clearTimer(entry);
  entry.connecting = true;
  const reconnecting = sessionById(entry.id)?.phase.kind === 'reconnecting';
  const cancellation = new AbortController();
  const isAborted = (): boolean => cancellation.signal.aborted;
  entry.attemptAbort = cancellation;
  const opened: string[] = [];
  try {
    const db = await sshDatabase();
    const host = getHost(db, entry.host.id);
    const chain = host === null ? null : hopChain(db, host);
    if (host === null || chain === null) {
      fail(entry, 'host-missing');
      return;
    }
    entry.host = host;
    if (reconnecting && chain.some(hop => usesStoredCredential(entry, hop))) {
      const foreground = waitForForeground(cancellation.signal);
      if (foreground !== null && !(await foreground)) {
        return;
      }
    }
    if (isAborted()) {
      return;
    }
    if (!canProceedWithSessionWork(entry)) {
      failIfInterrupted(entry);
      return;
    }
    entry.attempt += 1;
    setPhase(entry, { kind: 'connecting', attempt: entry.attempt });

    const ssh = await sshPackage();
    await waitForSshClear();
    if (isAborted()) {
      return;
    }
    if (!canProceedWithSessionWork(entry)) {
      failIfInterrupted(entry);
      return;
    }
    if (!(await openChain({ entry, db, ssh, opened }, chain, null))) {
      return;
    }

    const targetSessionId = opened.at(-1) ?? null;
    if (targetSessionId === null) {
      await abandonOpened(entry, opened);
      fail(entry, 'Protocol');
      return;
    }
    entry.jumpSessionIds = opened.slice(0, -1);
    entry.nativeSessionId = targetSessionId;
    forgetOpeningIds(opened);
    patchSession(entry.id, { nativeSessionId: targetSessionId });
    if (!canProceedWithSessionWork(entry)) {
      const interrupted = isSignOutActive();
      await abandonOpened(entry, opened);
      failIfInterrupted(entry, interrupted);
      return;
    }

    const shellId = await ssh.openShell(targetSessionId, { term: TERMINAL_TYPE });
    if (isAborted() || !canProceedWithSessionWork(entry)) {
      const interrupted = isSignOutActive();
      closeShellQuietlySync(ssh, shellId);
      await abandonOpened(entry, opened);
      if (!isAborted()) {
        failIfInterrupted(entry, interrupted);
      }
      return;
    }
    updateHost(db, host.id, { lastConnectedAt: Date.now() });
    patchSession(entry.id, {
      shellId,
      pendingCommand: host.tmuxAttach ? tmuxAttachCommand(host) : null,
      phase: { kind: 'connected' },
    });
    if (entry.reconnecting) {
      entry.reconnecting = false;
      trackSshReconnect('succeeded');
    } else {
      trackSshConnectSucceeded(host.authMethod);
    }
    // A listening port belongs to the connection that opened it, so the
    // forwards start here rather than on the screen that shows them.
    await autoStartForwards(entry.id, targetSessionId, listForwardsForHost(db, host.id));
  } catch (error) {
    fail(entry, reasonOf(error));
  } finally {
    forgetOpeningIds(opened);
    entry.attemptAbort = null;
    entry.connecting = false;
    entry.connectAttemptId = null;
    entry.connectAttemptTarget = null;
  }
}

/**
 * The hosts this session opens, outermost first: the target last, each jump
 * host before the host that jumps through it. Null when a stored hop is gone.
 */
function hopChain(db: SshDatabase, host: SshHost): SshHost[] | null {
  const chain = [host];
  const seen = new Set([host.id]);
  let current = host;
  while (current.jumpHostId !== null) {
    if (seen.has(current.jumpHostId)) {
      return null;
    }
    const jump = getHost(db, current.jumpHostId);
    if (jump === null) {
      return null;
    }
    seen.add(jump.id);
    chain.unshift(jump);
    current = jump;
  }
  return chain;
}

/**
 * The authentication the next attempt sends for `host`. `null` means a sheet is
 * open and the session continues when its answer arrives.
 */
async function authFor(entry: LiveSession, db: SshDatabase, host: SshHost): Promise<AuthResult> {
  if (!canProceedWithSessionWork(entry)) {
    return { kind: isSignOutActive() ? 'interrupted' : 'cancelled' };
  }
  if (host.authMethod === 'password') {
    const password = passwordFor(host, entry.passwords);
    if (password === null) {
      entry.authHostId = host.id;
      setPhase(entry, {
        kind: 'awaiting-password',
        failed: false,
        label: host.id === entry.host.id ? null : host.label,
      });
      finishReconnect(entry, 'requires_input');
      return { kind: 'cancelled' };
    }
    if (usesStoredCredential(entry, host)) {
      // No key is sent here, so the prompt asks for the device unlock only.
      if (
        !(await requireKeyAccess(i18n.t('ssh.storage.lockedTitle'), entry.attemptAbort?.signal))
      ) {
        if (!canProceedWithSessionWork(entry)) {
          return { kind: isSignOutActive() ? 'interrupted' : 'cancelled' };
        }
        if (!entry.attemptAbort?.signal.aborted) {
          fail(entry, 'AuthCancelled');
        }
        return { kind: 'cancelled' };
      }
      if (!canProceedWithSessionWork(entry)) {
        return { kind: isSignOutActive() ? 'interrupted' : 'cancelled' };
      }
    }
    return { kind: 'auth', auth: { type: 'password', password } };
  }

  if (host.authMethod === 'key') {
    const key = host.keyId === null ? null : getKey(db, host.keyId);
    if (key === null) {
      fail(entry, 'key-missing');
      return { kind: 'cancelled' };
    }
    if (!(await requireKeyAccess(i18n.t('ssh.session.keyPrompt'), entry.attemptAbort?.signal))) {
      if (!entry.attemptAbort?.signal.aborted) {
        fail(entry, 'AuthCancelled');
      }
      return { kind: 'cancelled' };
    }
    if (!canProceedWithSessionWork(entry)) {
      return { kind: isSignOutActive() ? 'interrupted' : 'cancelled' };
    }
    const passphrase = entry.passphrase ?? key.passphrase ?? undefined;
    try {
      const ssh = await sshPackage();
      ssh.parsePrivateKey(key.privateKeyOpenssh, passphrase);
    } catch (error) {
      const reason = reasonOf(error);
      if (reason === 'WrongPassphrase') {
        setPhase(entry, { kind: 'awaiting-passphrase', failed: passphrase !== undefined });
        finishReconnect(entry, 'requires_input');
        return { kind: 'cancelled' };
      }
      fail(entry, reason);
      return { kind: 'cancelled' };
    }
    return {
      kind: 'auth',
      auth: { type: 'key', privateKeyOpenssh: key.privateKeyOpenssh, passphrase },
    };
  }

  return { kind: 'auth', auth: { type: 'keyboardInteractive' } };
}

function tmuxAttachCommand(host: SshHost): string | null {
  if (host.tmuxSessionName !== null && hasControlChars(host.tmuxSessionName)) {
    return null;
  }
  const requested = host.tmuxSessionName?.trim() ?? '';
  const name = requested.length === 0 ? DEFAULT_TMUX_SESSION : requested;
  return `tmux new -A -s ${quoteShellArg(name)}\r`;
}

function reasonOf(cause: unknown): SshCloseReason {
  const code = nativeErrorCode(cause);
  const match = SSH_ERROR_CODES.find(candidate => candidate === code);
  return match ?? 'Protocol';
}
