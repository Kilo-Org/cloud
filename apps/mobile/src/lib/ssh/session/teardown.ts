import type * as SshPackage from '../../../../modules/kilo-ssh/src';

import { isProtectedDataAvailable } from '@/lib/protected-data';
import { captureTelemetry } from '@/lib/telemetry/error-sink';

import { clearCreatedKeyId } from '../created-key';
import { markSshStoreClearPending } from '../database';
import { clearSshFileCaches } from '../files/cache-cleanup';
import { clearAllTransfers } from '../files/transfers-state';
import { clearAllSessionForwards } from '../forwards-runtime';
import { sshPackage } from '../native';
import { confirmSshStoreClearDurable, persistSshStoreClearPending } from '../store-clear';
import { resetKeyAccess } from './biometric-state';
import { clearIdleNotify } from './idle-notify';
import { clearTimer, live, openingNativeSessionIds } from './live';
import {
  cancelPromptsQuietlySync,
  closeShellQuietlySync,
  disconnectNativeSessions,
  disconnectSequentially,
  drainInFlightConnects,
  enqueueSshClear,
  rejectHostKeyQuietlySync,
} from './native-teardown';
import { clearSshSessionOwner } from './owner';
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

type SshSessionTeardown = Readonly<{
  generation: number;
  cleared: Promise<void>;
}>;

/**
 * Tears down all live SSH sessions, port forwards, SFTP transfers, in-memory
 * credentials, key-unlock state, and persisted session ownership at an account
 * boundary (sign-out, direct account switch, or signed-out launch).
 *
 * All JavaScript state is cleared synchronously before the first `await`, so a
 * subsequent account never observes prior sessions, credentials, or timers.
 * Native disconnection and the persisted SQLCipher SSH store wipe run
 * best-effort on the serialized clear barrier. Once the barrier settles, the
 * returned promise rejects only when the store wipe could be neither completed
 * nor durably recorded as pending, so a direct account switch stops before
 * publishing the next account's grant.
 */
export async function clearSshSessions(): Promise<void> {
  const { generation, cleared } = startSshSessionTeardown();
  await cleared;
  await confirmSshStoreClearDurable(generation);
}

function startSshSessionTeardown(): SshSessionTeardown {
  const storeClearGeneration = markSshStoreClearPending();
  const tracked: TrackedSessionHandles[] = [];
  for (const entry of live.values()) {
    const hostKeyRequestId = entry.hostKey?.requestId ?? null;
    const promptsRequestId = entry.prompts?.requestId ?? null;
    clearTimer(entry);
    entry.attemptAbort?.abort();
    entry.passwords.clear();
    entry.passphrase = null;
    entry.authHostId = null;
    entry.hostKey = null;
    entry.prompts = null;
    const shellId = sessionById(entry.id)?.shellId ?? null;
    const nativeChain: string[] = [];
    if (entry.nativeSessionId !== null) {
      nativeChain.push(entry.nativeSessionId);
    }
    for (const hopId of entry.jumpSessionIds.toReversed()) {
      nativeChain.push(hopId);
    }
    tracked.push({ shellId, hostKeyRequestId, promptsRequestId, nativeChain });
  }
  const openingIds = [...openingNativeSessionIds.keys()].toReversed();
  openingNativeSessionIds.clear();
  live.clear();

  clearSessions();
  const forwardsTeardown = clearAllSessionForwards();
  clearIdleNotify();
  clearAllTransfers();
  clearSshFileCaches();
  resetKeyAccess();
  clearCreatedKeyId();
  const ownerTeardown = clearSshSessionOwner();

  const cleared = enqueueSshClear(async () => {
    const storeTeardown = (async () => {
      if (!isProtectedDataAvailable()) {
        return;
      }
      try {
        await persistSshStoreClearPending(storeClearGeneration);
        const { clearPersistedSshStore } = await import('../store');
        await clearPersistedSshStore(storeClearGeneration);
      } catch (error) {
        captureTelemetry({
          error,
          level: 'warning',
          tags: { 'error.subsystem': 'ssh', 'error.operation': 'clear-store' },
          fingerprint: ['ssh', 'clear-store'],
        });
      }
    })();
    await Promise.all([
      forwardsTeardown,
      ownerTeardown,
      disconnectTrackedAndRegistry(tracked, openingIds),
      storeTeardown,
    ]);
  });
  return { generation: storeClearGeneration, cleared };
}

/**
 * Fire-and-forget entry point for synchronous account-boundary clears such as
 * `clearSessionScopedState`. Never throws and never leaves an unhandled
 * rejection.
 */
export async function clearSshSessionsBestEffort(): Promise<void> {
  try {
    await clearSshSessions();
  } catch {
    // Sign-out clears the in-memory state synchronously; a direct account
    // switch awaits clearSshSessions itself and surfaces the failure.
  }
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
  openingIds: readonly string[]
): Promise<void> {
  const ssh = await loadSshPackage();
  if (ssh === null) {
    return;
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
  const disconnected = new Set<string>();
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
      await disconnectSequentially(ssh, uniqueChain, disconnected);
    }),
    disconnectSequentially(ssh, openingChain, disconnected),
  ]);

  await drainInFlightConnects();

  // Sweep the native registry to disconnect any sessions or forwards that were
  // not tracked in JS (e.g. surviving a JS reload, unmatched hosts, or a
  // signed-out launch against a kept-alive process).
  let registryForwards: ForwardInfo[] = [];
  try {
    registryForwards = await ssh.listForwards();
  } catch {
    // Best-effort: continue with session sweep.
  }

  let registrySessions: SessionInfo[] = [];
  try {
    registrySessions = await ssh.listSessions();
  } catch {
    // Best-effort: tracked handles were already disconnected above.
  }

  const remainingSessions = registrySessions.filter(
    session => !disconnected.has(session.sessionId)
  );
  await disconnectNativeSessions(remainingSessions, registryForwards, ssh);
}
