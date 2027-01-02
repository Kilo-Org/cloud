import type * as SshPackage from '../../../../modules/kilo-ssh/src';

import { clearCreatedKeyId } from '../created-key';
import { clearSshFileCaches } from '../files/cache-cleanup';
import { clearAllTransfers } from '../files/transfers-state';
import { clearAllSessionForwards } from '../forwards-runtime';
import { sshPackage } from '../native';
import { resetKeyAccess } from './biometric-state';
import { clearIdleNotify } from './idle-notify';
import { clearLiveSessionRuntime, live, openingNativeSessionIds } from './live';
import {
  cancelPromptsQuietlySync,
  closeShellQuietlySync,
  disconnectNativeSessions,
  disconnectSequentially,
  drainInFlightConnects,
  enqueueSshClear,
  rejectHostKeyQuietlySync,
} from './native-teardown';
import { beginSshSessionOwnerClear, completeSshSessionOwnerClear } from './owner';
import { clearSessions, sessionById } from './session-store';

type ForwardInfo = SshPackage.ForwardInfo;
type SessionInfo = SshPackage.SessionInfo;

type TrackedSessionHandles = Readonly<{
  shellId: string | null;
  hostKeyRequestId: string | null;
  promptsRequestId: string | null;
  /** Target session id first, followed by jump hops innermost-to-outermost. */
  nativeChain: readonly string[];
}>;

/**
 * Tears down all live SSH sessions, port forwards, SFTP transfers, in-memory
 * credentials, key-unlock state, and persisted session ownership at an account
 * boundary (sign-out, direct account switch, or signed-out launch).
 *
 * All JavaScript state is cleared synchronously before the first `await`, so a
 * subsequent account never observes prior sessions, credentials, or timers.
 * Native disconnection runs on the serialized clear barrier.
 */
function clearSshSessionsWithFailureMode(surfaceFailure: boolean): Promise<void> {
  const tracked: TrackedSessionHandles[] = [];
  for (const entry of live.values()) {
    const hostKeyRequestId = entry.hostKey?.requestId ?? null;
    const promptsRequestId = entry.prompts?.requestId ?? null;
    const shellId = sessionById(entry.id)?.shellId ?? null;
    const nativeChain: string[] = [];
    if (entry.nativeSessionId !== null) {
      nativeChain.push(entry.nativeSessionId);
    }
    // eslint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed()
    for (const hopId of [...entry.jumpSessionIds].reverse()) {
      nativeChain.push(hopId);
    }
    tracked.push({ shellId, hostKeyRequestId, promptsRequestId, nativeChain });
    clearLiveSessionRuntime(entry);
  }
  // eslint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed()
  const openingIds = [...openingNativeSessionIds.keys()].reverse();
  openingNativeSessionIds.clear();
  live.clear();

  clearSessions();
  const forwardsTeardown = clearAllSessionForwards();
  clearIdleNotify();
  clearAllTransfers();
  clearSshFileCaches();
  resetKeyAccess();
  clearCreatedKeyId();
  const ownerClearToken = beginSshSessionOwnerClear();

  return enqueueSshClear(
    async () => {
      const verified = await disconnectTrackedAndRegistry(tracked, openingIds, forwardsTeardown);
      if (verified) {
        await completeSshSessionOwnerClear(ownerClearToken);
        return;
      }
      if (surfaceFailure) {
        throw new Error('SSH session teardown could not be verified');
      }
    },
    { surfaceFailure }
  );
}

/**
 * Tears down live SSH state best effort: native disconnection never rejects.
 */
export function clearSshSessions(): Promise<void> {
  return clearSshSessionsWithFailureMode(false);
}

/**
 * Tears down live SSH state and rejects when native teardown cannot be
 * verified, so an account boundary can refuse to publish over surviving
 * sessions.
 */
export function clearSshSessionsStrict(): Promise<void> {
  return clearSshSessionsWithFailureMode(true);
}

async function loadSshPackage(): Promise<typeof SshPackage | null> {
  try {
    return await sshPackage();
  } catch {
    // Build without the native SSH module: nothing native exists to disconnect.
    return null;
  }
}

async function disconnectTrackedAndRegistry(
  tracked: readonly TrackedSessionHandles[],
  openingIds: readonly string[],
  forwardsTeardown: Promise<void>
): Promise<boolean> {
  const ssh = await loadSshPackage();
  if (ssh === null) {
    await forwardsTeardown;
    // The native package could not be loaded, so teardown is unverified: the
    // owner record stays until a native pass can confirm it.
    return false;
  }

  for (const item of tracked) {
    if (item.hostKeyRequestId !== null) {
      rejectHostKeyQuietlySync(ssh, item.hostKeyRequestId);
    }
    if (item.promptsRequestId !== null) {
      cancelPromptsQuietlySync(ssh, item.promptsRequestId);
    }
    if (item.shellId !== null) {
      closeShellQuietlySync(ssh, item.shellId);
    }
  }

  const seen = new Set<string>();
  const openingChain = openingIds.filter(nativeId => !seen.has(nativeId));
  for (const nativeId of openingChain) {
    seen.add(nativeId);
  }
  await Promise.all([
    ...tracked.map(async item => {
      const uniqueChain: string[] = [];
      for (const nativeId of item.nativeChain) {
        if (!seen.has(nativeId)) {
          seen.add(nativeId);
          uniqueChain.push(nativeId);
        }
      }
      await disconnectSequentially(ssh, uniqueChain);
    }),
    disconnectSequentially(ssh, openingChain),
  ]);

  let verified = await drainInFlightConnects();
  await forwardsTeardown;

  // Sweep the native registry to disconnect any sessions or forwards that were
  // not tracked in JS (e.g. surviving a JS reload, unmatched hosts, or a
  // signed-out launch against a kept-alive process). Even when a prior step
  // could not be verified, still attempt the best-effort sweep.
  let registryForwards: ForwardInfo[] = [];
  try {
    registryForwards = await ssh.listForwards();
  } catch {
    verified = false;
  }

  let registrySessions: SessionInfo[] = [];
  try {
    registrySessions = await ssh.listSessions();
  } catch {
    verified = false;
  }

  const disconnectedAll = await disconnectNativeSessions(registrySessions, registryForwards, ssh);
  return verified && disconnectedAll;
}
