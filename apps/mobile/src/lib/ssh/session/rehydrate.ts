/* eslint-disable max-lines -- one module owns rehydration ownership fences, forward adoption, and cleanup ordering. */
import { type ForwardInfo, type SessionInfo } from '../../../../modules/kilo-ssh/src';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

import { adoptForwards } from '../forwards-runtime';
import { listForwards, type SshForward } from '../forwards';
import { listHosts } from '../hosts';
import { sshPackage } from '../native';
import { sshDatabase } from '../store';
import { live, openingNativeSessionIds } from './live';
import { ensureSshEvents } from './manager';
import { disconnectNativeSessions, enqueueSshClear, waitForSshClear } from './native-teardown';
import {
  captureSshSessionOwnerClearGeneration,
  clearSshSessionOwner,
  isSshSessionOwnerClearCurrent,
  markPreRuntimeSshOwnerVerified,
  readPreRuntimeSshSessionOwner,
  recordSshSessionOwner,
} from './owner';
import {
  closePreReadStale,
  closeStale,
  snapshotPreReadNativeIds,
  stopOrphans,
} from './rehydrate-cleanup';
import { type ForwardTarget, nativeTarget, planForwards, planSessions } from './rehydrate-plan';
import { markSessionsRehydrated, sessionsRehydrated, writeSession } from './session-store';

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
    const result = await adoptRegistrySessions(ownerUserId, authEpoch);
    if (result === null) {
      return NOTHING;
    }
    if (isRehydrationCurrent(authEpoch)) {
      rehydratedOwner = { userId: ownerUserId, authEpoch };
      markSessionsRehydrated();
    }
    return result;
  } catch {
    // A store that would not open is the storage error's own screen to report;
    // leaving rehydration incomplete lets a later pass retry.
    return NOTHING;
  }
}

async function adoptRegistrySessions(
  ownerUserId: string | null,
  authEpoch: number
): Promise<Rehydration | null> {
  const ownerClearGeneration = captureSshSessionOwnerClearGeneration();
  const isCurrent = () =>
    isRehydrationCurrent(authEpoch) && isSshSessionOwnerClearCurrent(ownerClearGeneration);
  const markOwnerVerified = () => markPreRuntimeSshOwnerVerified(ownerClearGeneration);
  const clearOwner = () => clearSshSessionOwner(ownerClearGeneration);
  await waitForSshClear();
  if (!isCurrent()) {
    return null;
  }

  const preReadNativeIds = snapshotPreReadNativeIds();
  const registry = await readRegistry();
  if (registry === null || !isCurrent()) {
    return null;
  }

  if (registry.sessions.length === 0 && registry.forwards.length === 0) {
    const closed = closePreReadStale(preReadNativeIds);
    const hasCurrentEpochLive = [...live.values()].some(entry => entry.authEpoch === authEpoch);
    await (hasCurrentEpochLive ? markOwnerVerified() : clearOwner());
    if (!isCurrent()) {
      return null;
    }
    return { adopted: 0, closed, orphans: 0, unmatched: 0 };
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
      openingNativeSessionIds.get(session.sessionId)?.authEpoch !== authEpoch &&
      (session.appSessionId === '' || !currentEpochAppIds.has(session.appSessionId))
  );
  const untrackedForwards = registry.forwards.filter(
    forward =>
      !currentEpochNativeIds.has(forward.sessionId) &&
      openingNativeSessionIds.get(forward.sessionId)?.authEpoch !== authEpoch
  );

  if (untrackedSessions.length > 0 || untrackedForwards.length > 0) {
    const storedOwner = await readPreRuntimeSshSessionOwner();
    if (!isCurrent()) {
      return null;
    }
    if (ownerUserId === null || storedOwner !== ownerUserId) {
      // Fail closed: surviving native sessions belong to a different account or
      // to a signed-out session. Serialize disconnection onto the shared clear
      // barrier so new attempts and subsequent rehydration passes wait for it.
      const foreignIds = new Set(untrackedSessions.map(session => session.sessionId));
      const foreignTeardown = { succeeded: false };
      await enqueueSshClear(async () => {
        try {
          const ssh = await sshPackage();
          foreignTeardown.succeeded = await disconnectNativeSessions(
            untrackedSessions,
            untrackedForwards,
            ssh
          );
        } catch {
          // Build without native SSH module: nothing native exists to disconnect.
          foreignTeardown.succeeded = false;
        }
        if (!foreignTeardown.succeeded || !isCurrent()) {
          return;
        }
        // Recompute after awaits so a session opened by the incoming account
        // while checking/disconnecting foreign sessions keeps its owner mirror.
        const hasCurrentEpochLive = [...live.values()].some(entry => entry.authEpoch === authEpoch);
        await (hasCurrentEpochLive ? markOwnerVerified() : clearOwner());
      });
      if (!foreignTeardown.succeeded || !isCurrent()) {
        return null;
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

  const alive = new Set(registry.sessions.map(session => session.sessionId));
  const closed = closePreReadStale(preReadNativeIds, alive);

  const db = await sshDatabase();
  if (!isCurrent()) {
    return null;
  }
  const hosts = listHosts(db);
  const tracked = new Set<string>();
  for (const [nativeId, opening] of openingNativeSessionIds) {
    if (opening.authEpoch === authEpoch) {
      tracked.add(nativeId);
    }
  }
  for (const entry of live.values()) {
    if (entry.nativeSessionId !== null) {
      tracked.add(entry.nativeSessionId);
    }
    for (const hopId of entry.jumpSessionIds) {
      tracked.add(hopId);
    }
  }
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
  }

  if (plan.adopt.length > 0 && ownerUserId !== null) {
    await recordSshSessionOwner(ownerUserId);
  }
  if (!isCurrent()) {
    return null;
  }
  await markOwnerVerified();
  if (!isCurrent()) {
    return null;
  }

  const adoptedEntries = [...live.values()].filter(entry => entry.nativeSessionId !== null);
  if (adoptedEntries.length > 0 && registry.forwards.length > 0) {
    const storedByHost = new Map<string, SshForward[]>();
    for (const stored of listForwards(db)) {
      const rows = storedByHost.get(stored.hostId);
      if (rows === undefined) {
        storedByHost.set(stored.hostId, [stored]);
      } else {
        rows.push(stored);
      }
    }
    for (const entry of adoptedEntries) {
      const nativeSessionId = entry.nativeSessionId;
      if (nativeSessionId !== null) {
        adoptedTargets.set(nativeSessionId, {
          sessionId: entry.id,
          forwards: storedByHost.get(entry.host.id) ?? [],
        });
      }
    }
  }

  const forwards = planForwards(registry.forwards, adoptedTargets);
  for (const group of forwards.adopt) {
    adoptForwards(group.sessionId, group.nativeSessionId, group.forwards);
  }
  await stopOrphans(forwards.orphans);
  if (!isCurrent()) {
    return null;
  }

  return {
    adopted: plan.adopt.length,
    closed,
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
