import { type ForwardInfo, type SessionInfo } from '../../../../modules/kilo-ssh/src';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

import { adoptForwards, resetSessionForwards } from '../forwards-runtime';
import { listForwardsForHost } from '../forwards';
import { listHosts } from '../hosts';
import { sshPackage } from '../native';
import { sshDatabase } from '../store';
import { forgetIdleNotify } from './idle-notify';
import { live } from './live';
import { ensureSshEvents } from './manager';
import { disconnectNativeSessions, enqueueSshClear, waitForSshClear } from './native-teardown';
import {
  clearSshSessionOwner,
  markPreRuntimeSshOwnerVerified,
  readPreRuntimeSshSessionOwner,
} from './owner';
import {
  type ForwardTarget,
  nativeTarget,
  planForwards,
  planSessions,
  planStale,
} from './rehydrate-plan';
import {
  markSessionsRehydrated,
  patchSession,
  sessionsRehydrated,
  writeSession,
} from './session-store';

export type Rehydration = {
  readonly adopted: number;
  readonly closed: number;
  readonly orphans: number;
  readonly unmatched: number;
};

type RehydrateOptions = Readonly<{
  /**
   * Currently signed-in user id. Native sessions are only adopted when their
   * persisted owner matches this id; missing or mismatched ownership fails
   * closed and disconnects the orphaned native sessions.
   */
  ownerUserId: string | null | undefined;
  /** Auth epoch captured when rehydration was requested. */
  authEpoch?: number;
}>;

const NOTHING: Rehydration = { adopted: 0, closed: 0, orphans: 0, unmatched: 0 };

/** What the native registry still holds, in the shape a plan reads it. */
type RegistrySnapshot = Readonly<{
  sessions: SessionInfo[];
  forwards: ForwardInfo[];
}>;

type RehydrationKey = Readonly<{
  userId: string | null;
  authEpoch: number;
}>;

let rehydratedOwner: RehydrationKey | null = null;
let inFlight: (RehydrationKey & { readonly promise: Promise<Rehydration> }) | null = null;
let inFlightId = 0;

function normalizeOwnerId(userId: string | null | undefined): string | null {
  if (userId == null) {
    return null;
  }
  const trimmed = userId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isRehydrationCurrent(authEpoch: number): boolean {
  return !isSignOutActive() && isCurrentAuthEpoch(authEpoch);
}

/**
 * Brings the manager back in line with the native registry for the active
 * authenticated account.
 *
 * Rehydration is bound to `(ownerUserId, authEpoch)`: any native session whose
 * persisted owner does not match `ownerUserId` (including after a sign-out or
 * account switch) is disconnected rather than adopted, and an in-flight pass
 * whose auth epoch becomes stale aborts without touching the store.
 *
 * A build without the module, or any failure reading the registry, leaves the
 * app exactly as it was: rehydration is an improvement over a stale screen, not
 * something a session may fail on.
 */
export function rehydrateSshSessions(options: RehydrateOptions): Promise<Rehydration> {
  const authEpoch = options.authEpoch ?? currentAuthEpoch();
  const ownerUserId = normalizeOwnerId(options.ownerUserId);
  if (!isRehydrationCurrent(authEpoch)) {
    return Promise.resolve(NOTHING);
  }
  if (
    sessionsRehydrated() &&
    rehydratedOwner?.userId === ownerUserId &&
    rehydratedOwner.authEpoch === authEpoch
  ) {
    return Promise.resolve(NOTHING);
  }
  if (inFlight?.userId === ownerUserId && inFlight.authEpoch === authEpoch) {
    return inFlight.promise;
  }

  inFlightId += 1;
  const requestId = inFlightId;
  const promise: Promise<Rehydration> = (async () => {
    try {
      return await runRehydration(ownerUserId, authEpoch);
    } finally {
      if (inFlightId === requestId) {
        inFlight = null;
      }
    }
  })();
  inFlight = { userId: ownerUserId, authEpoch, promise };
  return promise;
}

async function runRehydration(ownerUserId: string | null, authEpoch: number): Promise<Rehydration> {
  try {
    return await adoptRegistrySessions(ownerUserId, authEpoch);
  } catch {
    // A store that would not open is the storage error's own screen to report;
    // this pass still ends, so no terminal keeps a "not read yet" placeholder.
    return NOTHING;
  } finally {
    if (isRehydrationCurrent(authEpoch)) {
      rehydratedOwner = { userId: ownerUserId, authEpoch };
      markSessionsRehydrated();
    }
  }
}

async function adoptRegistrySessions(
  ownerUserId: string | null,
  authEpoch: number
): Promise<Rehydration> {
  await waitForSshClear();
  if (!isRehydrationCurrent(authEpoch)) {
    return NOTHING;
  }

  const registry = await readRegistry();
  if (registry === null || !isRehydrationCurrent(authEpoch)) {
    return NOTHING;
  }

  const currentEpochNativeIds = new Set<string>();
  const currentEpochAppIds = new Set<string>();
  for (const entry of live.values()) {
    if (entry.authEpoch === authEpoch) {
      currentEpochAppIds.add(entry.id);
      if (entry.nativeSessionId !== null) {
        currentEpochNativeIds.add(entry.nativeSessionId);
      }
      for (const hopId of entry.jumpSessionIds) {
        currentEpochNativeIds.add(hopId);
      }
    }
  }
  const untrackedSessions = registry.sessions.filter(
    session =>
      !currentEpochNativeIds.has(session.sessionId) &&
      (session.appSessionId === '' || !currentEpochAppIds.has(session.appSessionId))
  );
  const untrackedForwards = registry.forwards.filter(
    forward => !currentEpochNativeIds.has(forward.sessionId)
  );

  if (untrackedSessions.length > 0 || untrackedForwards.length > 0) {
    const storedOwner = await readPreRuntimeSshSessionOwner();
    if (!isRehydrationCurrent(authEpoch)) {
      return NOTHING;
    }
    if (ownerUserId === null || storedOwner !== ownerUserId) {
      // Fail closed: surviving native sessions belong to a different account or
      // to a signed-out session. Serialize disconnection onto the shared clear
      // barrier so new attempts and subsequent rehydration passes wait for it.
      const foreignIds = new Set(untrackedSessions.map(session => session.sessionId));
      await enqueueSshClear(async () => {
        try {
          const ssh = await sshPackage();
          await disconnectNativeSessions(untrackedSessions, untrackedForwards, ssh);
        } catch {
          // Build without native SSH module: nothing native exists to disconnect.
        }
        if (!isRehydrationCurrent(authEpoch)) {
          return;
        }
        // Recompute after awaits so a session opened by the incoming account
        // while checking/disconnecting foreign sessions keeps its owner mirror.
        const hasCurrentEpochLive = [...live.values()].some(
          entry => entry.authEpoch === authEpoch
        );
        await (hasCurrentEpochLive ? markPreRuntimeSshOwnerVerified() : clearSshSessionOwner());
      });
      if (!isRehydrationCurrent(authEpoch)) {
        return NOTHING;
      }
      for (const entry of live.values()) {
        if (
          entry.authEpoch !== authEpoch ||
          (entry.nativeSessionId !== null && foreignIds.has(entry.nativeSessionId))
        ) {
          closeStale(entry.id);
        }
      }
      return {
        adopted: 0,
        closed: untrackedSessions.length,
        orphans: untrackedForwards.length,
        unmatched: 0,
      };
    }
  }

  await markPreRuntimeSshOwnerVerified();
  if (!isRehydrationCurrent(authEpoch)) {
    return NOTHING;
  }

  const alive = new Set(registry.sessions.map(session => session.sessionId));
  const stale = planStale([...live.values()], alive);
  for (const id of stale) {
    closeStale(id);
  }

  const db = await sshDatabase();
  if (!isRehydrationCurrent(authEpoch)) {
    return NOTHING;
  }
  const hosts = listHosts(db);
  const tracked = new Set(
    [...live.values()].map(entry => entry.nativeSessionId).filter((id): id is string => id !== null)
  );
  const plan = planSessions(registry.sessions, hosts, tracked);
  const adoptedTargets = new Map<string, ForwardTarget>();

  for (const item of plan.adopt) {
    // The row keeps the id its screen already names, so a route restored from
    // the navigation state resolves to this connection instead of a closed one.
    const id = item.appSessionId;
    live.set(id, {
      id,
      authEpoch,
      host: item.host,
      nativeSessionId: item.native.sessionId,
      attempt: 1,
      reconnecting: false,
      timer: null,
      hostKey: null,
      prompts: null,
      passwords: new Map(),
      authHostId: null,
      jumpSessionIds: item.jumpSessionIds,
      passphrase: null,
      connecting: false,
      attemptAbort: null,
      connectAttemptId: null,
    });
    writeSession({
      id,
      hostId: item.host.id,
      label: item.host.label,
      target: nativeTarget(item.native),
      startedAt: Date.now(),
      phase: { kind: 'connected' },
      shellId: item.shellId,
      nativeSessionId: item.native.sessionId,
      pendingCommand: null,
    });
    adoptedTargets.set(item.native.sessionId, {
      sessionId: id,
      forwards: listForwardsForHost(db, item.host.id),
    });
  }

  for (const entry of live.values()) {
    if (entry.nativeSessionId !== null && !adoptedTargets.has(entry.nativeSessionId)) {
      adoptedTargets.set(entry.nativeSessionId, {
        sessionId: entry.id,
        forwards: listForwardsForHost(db, entry.host.id),
      });
    }
  }

  const forwards = planForwards(registry.forwards, adoptedTargets);
  for (const group of forwards.adopt) {
    adoptForwards(group.sessionId, group.nativeSessionId, group.forwards);
  }
  await stopOrphans(forwards.orphans);

  return {
    adopted: plan.adopt.length,
    closed: stale.length,
    orphans: forwards.orphans.length,
    unmatched: plan.unmatched.length,
  };
}

async function readRegistry(): Promise<RegistrySnapshot | null> {
  try {
    const ssh = await sshPackage();
    await ensureSshEvents();
    return {
      sessions: await ssh.listSessions(),
      forwards: await ssh.listForwards(),
    };
  } catch {
    return null;
  }
}

/**
 * A session whose socket died while nothing was listening: the app keeps its
 * screen, but nothing in it may still claim a connection.
 */
function closeStale(id: string): void {
  const entry = live.get(id);
  if (entry !== undefined) {
    entry.nativeSessionId = null;
    entry.jumpSessionIds = [];
    entry.connecting = false;
  }
  patchSession(id, {
    phase: { kind: 'closed', reason: 'disconnected', retryable: false },
    shellId: null,
    nativeSessionId: null,
    pendingCommand: null,
  });
  forgetIdleNotify(id);
  void resetSessionForwards(id);
}

async function stopOrphans(orphans: readonly string[]): Promise<void> {
  if (orphans.length === 0) {
    return;
  }
  try {
    const ssh = await sshPackage();
    await Promise.all(
      orphans.map(orphan =>
        ssh.stopForwardById(orphan).catch(() => {
          // The connection the listener ran on is already gone.
        })
      )
    );
  } catch {
    // Without the module there is nothing listening to stop.
  }
}
