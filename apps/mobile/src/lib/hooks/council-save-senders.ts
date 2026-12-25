import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { type CouncilConfig } from '@/lib/code-reviewer-config';

export const COUNCIL_SAVE_DEBOUNCE_MS = 500;

/** The council fields one coalesced write touches. */
export type CouncilSavePatch = {
  council?: CouncilConfig;
  councilEnabledRepositoryIds?: (number | string)[];
};

/** The full council state the user intends to see in the cache. */
export type CouncilSaveState = {
  council: CouncilConfig;
  councilEnabledRepositoryIds: (number | string)[];
};

/** The last server-confirmed snapshot, keeping `null` for an unstored council. */
export type CouncilSaveServerState = CouncilSaveState & {
  storedCouncil: CouncilConfig | null;
};

export type CouncilSaveVars = {
  patch: CouncilSavePatch;
  optimisticState: CouncilSaveState;
  // The auth epoch that armed this send. Its callbacks act only while that
  // epoch is current.
  authEpoch: number;
};

export type CouncilSaveSender = {
  timer: ReturnType<typeof setTimeout> | null;
  // The latest user-intended council state. Null means no toggle is pending.
  pendingState: CouncilSaveState | null;
  // The last server-confirmed council state. Null means the server state is not
  // yet known (no toggle and no refetch have synced it).
  serverState: CouncilSaveServerState | null;
  // Optimistic states of dispatched saves that have not settled yet, in the
  // order they were sent. The account save chain applies them in that order,
  // so the last entry is where the server lands once every in-flight save
  // succeeds.
  inFlightStates: CouncilSaveState[];
  // The mutation trigger of the hook instance that currently owns this key.
  mutate: ((vars: CouncilSaveVars) => void) | null;
  // The auth epoch this sender's state belongs to.
  epoch: number;
};

// One pending debounced send per scope+platform. The timer closes over the
// sender state, so a remount never retargets an older timer. Each entry records
// the auth epoch it was created under, and an entry created under another
// epoch is replaced before it is read.
const councilSaveSenders = new Map<string, CouncilSaveSender>();

/**
 * True while `epoch` is the current auth epoch and no sign-out teardown is in
 * flight. The debounce fire, the refetch resync, and the save callbacks check
 * it before they read or write the shared sender entry.
 */
export function isCouncilSaveEpochCurrent(epoch: number): boolean {
  return isCurrentAuthEpoch(epoch) && !isSignOutActive();
}

export function getCouncilSaveSender(key: string, epoch: number): CouncilSaveSender {
  const existing = councilSaveSenders.get(key);
  if (existing?.epoch === epoch) {
    return existing;
  }
  clearTimeout(existing?.timer ?? undefined);
  const sender: CouncilSaveSender = {
    timer: null,
    pendingState: null,
    serverState: null,
    inFlightStates: [],
    mutate: null,
    epoch,
  };
  councilSaveSenders.set(key, sender);
  return sender;
}

/**
 * Drops every pending debounced send together with its armed timer.
 * `clearSessionScopedState` calls this from the account boundary.
 */
export function clearCouncilSaveSenders(): void {
  for (const sender of councilSaveSenders.values()) {
    clearTimeout(sender.timer ?? undefined);
  }
  councilSaveSenders.clear();
}

function sameIds(a: readonly (number | string)[], b: readonly (number | string)[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const ids = new Set(b);
  return a.every(id => ids.has(id));
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return a.every((value, index) => value === b[index]);
}

export function sameCouncil(a: CouncilConfig, b: CouncilConfig): boolean {
  if (
    a.enabled !== b.enabled ||
    a.aggregation_strategy !== b.aggregation_strategy ||
    !sameStringList(a.required_labels ?? [], b.required_labels ?? []) ||
    a.specialists.length !== b.specialists.length
  ) {
    return false;
  }
  return a.specialists.every((specialist, index) => {
    const other = b.specialists[index];
    return (
      other !== undefined &&
      specialist.id === other.id &&
      specialist.role === other.role &&
      specialist.name === other.name &&
      specialist.enabled === other.enabled &&
      specialist.required === other.required &&
      specialist.lens === other.lens
    );
  });
}

export function sameCouncilState(a: CouncilSaveState, b: CouncilSaveState): boolean {
  return (
    sameCouncil(a.council, b.council) &&
    sameIds(a.councilEnabledRepositoryIds, b.councilEnabledRepositoryIds)
  );
}

/**
 * Schedules a trailing-edge debounced send. The patch is computed at fire time
 * from the pending intent and where the server will land once the saves already
 * in flight settle, so rapid toggles coalesce into one request, a toggle
 * returned to the settled state sends nothing, and a toggle that reverts an
 * in-flight save is still sent.
 */
export function scheduleCouncilSend(sender: CouncilSaveSender): void {
  if (sender.timer) {
    clearTimeout(sender.timer);
  }
  sender.timer = setTimeout(() => {
    sender.timer = null;
    if (!isCouncilSaveEpochCurrent(sender.epoch)) {
      sender.pendingState = null;
      return;
    }
    const pending = sender.pendingState;
    const server = sender.serverState;
    if (pending === null || server === null) {
      return;
    }
    const inFlight = sender.inFlightStates;
    // The server will move past `serverState` as the dispatched saves settle,
    // so compare the intent against the last of those targets. Comparing only
    // against the last confirmed snapshot would drop a revert made while an
    // earlier save is still in flight (or after it moved the target).
    const baseline = inFlight.at(-1) ?? server;
    const councilChanged = !sameCouncil(pending.council, baseline.council);
    const idsChanged = !sameIds(
      pending.councilEnabledRepositoryIds,
      baseline.councilEnabledRepositoryIds
    );
    if (!councilChanged && !idsChanged) {
      // While a save is in flight, keep the intent so the settle callbacks can
      // confirm it or roll it back against the failed save. Only a confirmed
      // match may clear it.
      if (inFlight.length > 0) {
        return;
      }
      // The intent now equals the server state, so nothing is left to send.
      // Clear it so a later refetch does not mistake it for live user intent.
      sender.pendingState = null;
      return;
    }
    const patch: CouncilSavePatch = {};
    // An opt-in only runs against a stored council, so a write that adds one
    // while the server has no stored council must carry the council config too.
    if (councilChanged || (server.storedCouncil === null && idsChanged)) {
      patch.council = pending.council;
    }
    // Turning the council off clears the opt-in list in the same patch: keeping
    // the ids would reactivate every repository when the switch went back on.
    if (idsChanged || (councilChanged && !pending.council.enabled)) {
      patch.councilEnabledRepositoryIds = pending.councilEnabledRepositoryIds;
    }
    const mutate = sender.mutate;
    if (mutate === null) {
      return;
    }
    const optimisticState: CouncilSaveState = {
      council: pending.council,
      councilEnabledRepositoryIds: pending.councilEnabledRepositoryIds,
    };
    sender.inFlightStates.push(optimisticState);
    mutate({
      patch,
      optimisticState,
      authEpoch: sender.epoch,
    });
  }, COUNCIL_SAVE_DEBOUNCE_MS);
}
