import { type CouncilConfig } from '@/lib/code-reviewer-config';
import {
  clearReviewConfigSaveAuxSlot,
  getReviewConfigSaveSender,
  isReviewConfigSaveEpochCurrent,
  notifyReviewConfigSaveState,
  REVIEW_CONFIG_SAVE_DEBOUNCE_MS,
  REVIEW_CONFIG_SAVE_SENDER_IDLE_TTL_MS,
  REVIEW_CONFIG_SAVE_SENDERS_MAX,
  type ReviewConfigSaveAuxSlot,
  reviewConfigSaveSenderCount,
} from '@/lib/hooks/review-config-save-senders';

export {
  isReviewConfigSaveEpochCurrent as isCouncilSaveEpochCurrent,
  REVIEW_CONFIG_SAVE_DEBOUNCE_MS as COUNCIL_SAVE_DEBOUNCE_MS,
  REVIEW_CONFIG_SAVE_SENDER_IDLE_TTL_MS as COUNCIL_SAVE_SENDER_IDLE_TTL_MS,
  REVIEW_CONFIG_SAVE_SENDERS_MAX as COUNCIL_SAVE_SENDERS_MAX,
};

/** The council fields one coalesced write touches. */
type CouncilSavePatch = {
  council?: CouncilConfig;
  councilEnabledRepositoryIds?: (number | string)[];
};

/** The full council state the user intends to see in the cache. */
export type CouncilSaveState = {
  council: CouncilConfig;
  councilEnabledRepositoryIds: (number | string)[];
};

/** The last server-confirmed snapshot, keeping `null` for an unstored council. */
type CouncilSaveServerState = CouncilSaveState & {
  storedCouncil: CouncilConfig | null;
};

/** One dispatched save and the delta it sends to the server. */
type CouncilSaveInFlight = {
  patch: CouncilSavePatch;
  optimisticState: CouncilSaveState;
};

export type CouncilSaveVars = {
  patch: CouncilSavePatch;
  optimisticState: CouncilSaveState;
  // The auth epoch that armed this send. Its callbacks act only while that
  // epoch is current.
  authEpoch: number;
};

type CouncilSaveSender = {
  timer: ReturnType<typeof setTimeout> | null;
  // The latest user-intended council state. Null means no toggle is pending.
  pendingState: CouncilSaveState | null;
  // The last server-confirmed council state. Null means the server state is not
  // yet known (no toggle and no refetch have synced it).
  serverState: CouncilSaveServerState | null;
  // Dispatched saves that have not settled yet, in the order they were sent.
  // The account save chain applies their patches in that order, so folding
  // them over the confirmed server state projects where the server lands once
  // every in-flight save succeeds (or where it lands when one fails).
  inFlight: CouncilSaveInFlight[];
  // The mutation trigger of the hook instance that currently owns this key.
  mutate: ((vars: CouncilSaveVars) => void) | null;
  // The async mutation trigger, when available, used to await a flush.
  mutateAsync?: ((vars: CouncilSaveVars) => Promise<void>) | null;
  // The auth epoch this sender's state belongs to.
  epoch: number;
  // Last read/write time, used to bound the idle sender cache.
  touchedAt: number;
};

type RegisteredCouncilSaveSender = CouncilSaveSender & ReviewConfigSaveAuxSlot;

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

function sameCouncil(a: CouncilConfig, b: CouncilConfig): boolean {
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
      specialist.lens === other.lens &&
      (specialist.instructions ?? null) === (other.instructions ?? null) &&
      (specialist.model_slug ?? null) === (other.model_slug ?? null) &&
      (specialist.thinking_effort ?? null) === (other.thinking_effort ?? null)
    );
  });
}

export function sameCouncilState(a: CouncilSaveState, b: CouncilSaveState): boolean {
  return (
    sameCouncil(a.council, b.council) &&
    sameIds(a.councilEnabledRepositoryIds, b.councilEnabledRepositoryIds)
  );
}

function applyPatch(
  server: CouncilSaveServerState,
  patch: CouncilSavePatch
): CouncilSaveServerState {
  return {
    council: patch.council ?? server.council,
    storedCouncil: patch.council ?? server.storedCouncil,
    councilEnabledRepositoryIds:
      patch.councilEnabledRepositoryIds ?? server.councilEnabledRepositoryIds,
  };
}

/**
 * Where the server will land once every in-flight save succeeds: the confirmed
 * server snapshot with the in-flight patches folded over it in send order.
 */
export function projectedCouncilState(sender: CouncilSaveSender): CouncilSaveState | null {
  if (sender.serverState === null) {
    return null;
  }
  let projected: CouncilSaveServerState = sender.serverState;
  for (const entry of sender.inFlight) {
    projected = applyPatch(projected, entry.patch);
  }
  return {
    council: projected.council,
    councilEnabledRepositoryIds: projected.councilEnabledRepositoryIds,
  };
}

/**
 * Removes a settled save from the in-flight queue. A successful save advances
 * the confirmed server state by its own patch only, so an earlier failed patch
 * the save did not resend is never mistaken for persisted state.
 */
export function releaseCouncilSave(
  sender: CouncilSaveSender,
  vars: CouncilSaveVars,
  applied: boolean
): void {
  const index = sender.inFlight.findIndex(
    entry => entry.optimisticState === vars.optimisticState && entry.patch === vars.patch
  );
  if (index === -1) {
    return;
  }
  const [entry] = sender.inFlight.splice(index, 1);
  sender.touchedAt = Date.now();
  if (applied && entry !== undefined && sender.serverState !== null) {
    sender.serverState = applyPatch(sender.serverState, entry.patch);
  }
  notifyReviewConfigSaveState();
}

/**
 * Keeps the pending intent alive whenever the projected server state does not
 * match it, rescheduling a send that carries the missing fields (for example a
 * field whose earlier save failed while a newer save was already in flight).
 */
export function reconcilePendingCouncilSave(sender: CouncilSaveSender): void {
  const pending = sender.pendingState;
  if (pending === null) {
    return;
  }
  const projected = projectedCouncilState(sender);
  if (projected === null) {
    return;
  }
  if (!sameCouncilState(pending, projected)) {
    scheduleCouncilSend(sender);
    return;
  }
  if (sender.inFlight.length === 0) {
    sender.pendingState = null;
    notifyReviewConfigSaveState();
  }
}

function buildCouncilSaveVars(sender: CouncilSaveSender): CouncilSaveVars | null {
  if (!isReviewConfigSaveEpochCurrent(sender.epoch)) {
    sender.pendingState = null;
    sender.inFlight = [];
    notifyReviewConfigSaveState();
    return null;
  }
  const pending = sender.pendingState;
  const server = sender.serverState;
  if (pending === null || server === null) {
    return null;
  }
  const inFlight = sender.inFlight;
  // The server will move past `serverState` as the dispatched saves settle,
  // so compare the intent against the state those patches project.
  // Comparing only against the last confirmed snapshot would drop a revert
  // made while an earlier save is still in flight (or after it moved the
  // target).
  const baseline = projectedCouncilState(sender) ?? server;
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
      return null;
    }
    // The intent now equals the server state, so nothing is left to send.
    // Clear it so a later refetch does not mistake it for live user intent.
    sender.pendingState = null;
    return null;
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
  const optimisticState: CouncilSaveState = {
    council: pending.council,
    councilEnabledRepositoryIds: pending.councilEnabledRepositoryIds,
  };
  return {
    patch,
    optimisticState,
    authEpoch: sender.epoch,
  };
}

function dispatchCouncilSend(
  sender: CouncilSaveSender,
  mode: 'debounce' | 'flush'
): Promise<void> | null {
  sender.touchedAt = Date.now();
  const vars = buildCouncilSaveVars(sender);
  if (vars === null) {
    return null;
  }
  if (mode === 'flush' && sender.mutateAsync != null) {
    const mutateAsync = sender.mutateAsync;
    sender.inFlight.push({ patch: vars.patch, optimisticState: vars.optimisticState });
    notifyReviewConfigSaveState();
    return (async () => {
      try {
        await mutateAsync(vars);
      } catch {
        // The save mutation reports its own failure and rolls back its baseline.
      }
    })();
  }
  const mutate = sender.mutate;
  if (mutate === null) {
    return null;
  }
  sender.inFlight.push({ patch: vars.patch, optimisticState: vars.optimisticState });
  notifyReviewConfigSaveState();
  mutate(vars);
  return mode === 'flush' ? Promise.resolve() : null;
}

function flushCouncilSend(sender: CouncilSaveSender): Promise<void> | null {
  if (sender.timer !== null) {
    clearTimeout(sender.timer);
    sender.timer = null;
    notifyReviewConfigSaveState();
  }
  return dispatchCouncilSend(sender, 'flush');
}

function createCouncilSaveSender(epoch: number, touchedAt: number): RegisteredCouncilSaveSender {
  const sender: RegisteredCouncilSaveSender = {
    timer: null,
    pendingState: null,
    serverState: null,
    inFlight: [],
    mutate: null,
    mutateAsync: null,
    epoch,
    touchedAt,
    isIdle: () =>
      sender.timer === null && sender.pendingState === null && sender.inFlight.length === 0,
    hasPending: () =>
      sender.timer !== null || sender.pendingState !== null || sender.inFlight.length > 0,
    clearTimer: () => {
      if (sender.timer !== null) {
        clearTimeout(sender.timer);
        sender.timer = null;
        notifyReviewConfigSaveState();
      }
    },
    clearPending: () => {
      if (sender.timer !== null) {
        clearTimeout(sender.timer);
        sender.timer = null;
      }
      sender.pendingState = null;
      sender.inFlight = [];
      notifyReviewConfigSaveState();
    },
    flush: () => flushCouncilSend(sender),
  };
  return sender;
}

export function getCouncilSaveSender(key: string, epoch: number): CouncilSaveSender {
  const now = Date.now();
  const canonical = getReviewConfigSaveSender(key, epoch);
  const existing = canonical.aux.get('council');
  if (existing !== undefined) {
    const sender = existing as RegisteredCouncilSaveSender;
    sender.touchedAt = now;
    return sender;
  }
  const sender = createCouncilSaveSender(epoch, now);
  canonical.aux.set('council', sender);
  return sender;
}

/**
 * Drops every pending debounced send together with its armed timer.
 * `clearSessionScopedState` calls this from the account boundary.
 */
export function clearCouncilSaveSenders(): void {
  clearReviewConfigSaveAuxSlot('council');
}

/** Test-only: how many scope+platform senders are currently retained. */
export function councilSaveSenderCount(): number {
  return reviewConfigSaveSenderCount();
}

/**
 * Schedules a trailing-edge debounced send. The patch is computed at fire time
 * from the pending intent and where the server will land once the saves already
 * in flight settle, so rapid toggles coalesce into one request, a toggle
 * returned to the settled state sends nothing, and a toggle that reverts an
 * in-flight save is still sent.
 */
export function scheduleCouncilSend(sender: CouncilSaveSender): void {
  sender.touchedAt = Date.now();
  if (sender.timer) {
    clearTimeout(sender.timer);
  }
  sender.timer = setTimeout(() => {
    sender.timer = null;
    notifyReviewConfigSaveState();
    void dispatchCouncilSend(sender, 'debounce');
  }, REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
  notifyReviewConfigSaveState();
}
