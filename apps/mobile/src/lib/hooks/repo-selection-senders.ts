import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  clearReviewConfigSaveAuxSlot,
  getReviewConfigSaveSender,
  isReviewConfigSaveEpochCurrent,
  notifyReviewConfigSaveState,
  REVIEW_CONFIG_SAVE_DEBOUNCE_MS,
  type ReviewConfigSaveAuxSlot,
} from '@/lib/hooks/review-config-save-senders';

export {
  isReviewConfigSaveEpochCurrent as isRepoSelectionEpochCurrent,
  REVIEW_CONFIG_SAVE_DEBOUNCE_MS as REPO_SELECTION_DEBOUNCE_MS,
};

type RepoSelectionDelta = {
  add: (number | string)[];
  remove: (number | string)[];
};

export type RepoSelectionSaveVars = RepoSelectionDelta & {
  optimisticSelection: (number | string)[];
  // The auth epoch that armed this send. Its callbacks act only while that
  // epoch is current.
  authEpoch: number;
};

type RepoSelectionInFlight = {
  // The unique dispatched vars object identifies this entry, even when a
  // later repair dispatch shares the same optimisticSelection array.
  vars: RepoSelectionSaveVars;
  patch: RepoSelectionDelta;
};

export type RepoSelectionSender = {
  timer: ReturnType<typeof setTimeout> | null;
  // The latest user-intended selection. Null means no toggle is pending.
  pendingSelection: (number | string)[] | null;
  // The last server-confirmed selection. Null means the server state is not
  // yet known (no toggle and no refetch have synced it).
  serverSelection: (number | string)[] | null;
  // Dispatched saves that have not settled yet, in the order they were sent.
  // The account save chain applies their deltas in that order, so folding them
  // over the confirmed server state projects where the server lands once every
  // in-flight save succeeds (or where it lands when one fails).
  inFlight: RepoSelectionInFlight[];
  // The mutation trigger of the hook instance that currently owns this key.
  mutate: ((vars: RepoSelectionSaveVars) => void) | null;
  // The async mutation trigger, when available, used to await a flush.
  mutateAsync?: ((vars: RepoSelectionSaveVars) => Promise<void>) | null;
  // The auth epoch this sender's selections belong to.
  epoch: number;
  isIdle(): boolean;
  hasPending(): boolean;
};

type RegisteredRepoSelectionSender = RepoSelectionSender & ReviewConfigSaveAuxSlot;

function applySelectionDelta(
  selection: (number | string)[],
  delta: RepoSelectionDelta
): (number | string)[] {
  const removed = new Set(delta.remove);
  const next = selection.filter(id => !removed.has(id));
  const existing = new Set(next);
  for (const id of delta.add) {
    if (!existing.has(id)) {
      next.push(id);
      existing.add(id);
    }
  }
  return next;
}

function projectedSelection(sender: RepoSelectionSender): (number | string)[] {
  let projected = sender.serverSelection ?? [];
  for (const entry of sender.inFlight) {
    projected = applySelectionDelta(projected, entry.patch);
  }
  return projected;
}

function buildRepoSelectionVars(sender: RepoSelectionSender): RepoSelectionSaveVars | null {
  if (!isReviewConfigSaveEpochCurrent(sender.epoch)) {
    sender.pendingSelection = null;
    sender.inFlight = [];
    notifyReviewConfigSaveState();
    return null;
  }
  const pending = sender.pendingSelection;
  if (pending === null) {
    return null;
  }
  const baseline = projectedSelection(sender);
  const baselineSet = new Set(baseline);
  const pendingSet = new Set(pending);
  const add = pending.filter(id => !baselineSet.has(id));
  const remove = baseline.filter(id => !pendingSet.has(id));
  if (add.length === 0 && remove.length === 0) {
    // While a save is in flight, keep the intent so the settle callbacks can
    // confirm it or roll it back against the failed save. Only a confirmed
    // match may clear it; a cleared intent would let a repeated flush resend
    // the same delta.
    if (sender.inFlight.length > 0) {
      return null;
    }
    // The intent now equals the server state, so nothing is left to send.
    // Clear it so a later refetch does not mistake it for live user intent.
    sender.pendingSelection = null;
    notifyReviewConfigSaveState();
    return null;
  }
  return { add, remove, optimisticSelection: pending, authEpoch: sender.epoch };
}

function recordRepoSelectionInFlight(
  sender: RepoSelectionSender,
  vars: RepoSelectionSaveVars
): void {
  sender.inFlight.push({
    vars,
    patch: { add: vars.add, remove: vars.remove },
  });
  notifyReviewConfigSaveState();
}

function dispatchRepoSelectionSend(sender: RepoSelectionSender): RepoSelectionSaveVars | null {
  const vars = buildRepoSelectionVars(sender);
  if (vars === null) {
    return null;
  }
  const mutate = sender.mutate;
  if (mutate === null) {
    return null;
  }
  recordRepoSelectionInFlight(sender, vars);
  mutate(vars);
  return vars;
}

function flushRepoSelectionSend(sender: RepoSelectionSender): Promise<void> | null {
  if (sender.timer !== null) {
    clearTimeout(sender.timer);
    sender.timer = null;
    notifyReviewConfigSaveState();
  }
  const vars = buildRepoSelectionVars(sender);
  if (vars === null) {
    return null;
  }
  if (sender.mutateAsync != null) {
    const mutateAsync = sender.mutateAsync;
    recordRepoSelectionInFlight(sender, vars);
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
  recordRepoSelectionInFlight(sender, vars);
  mutate(vars);
  return Promise.resolve();
}

function createRepoSelectionSender(epoch: number): RegisteredRepoSelectionSender {
  const sender: RegisteredRepoSelectionSender = {
    timer: null,
    pendingSelection: null,
    serverSelection: null,
    inFlight: [],
    mutate: null,
    mutateAsync: null,
    epoch,
    isIdle: () =>
      sender.timer === null && sender.pendingSelection === null && sender.inFlight.length === 0,
    hasPending: () =>
      sender.timer !== null || sender.pendingSelection !== null || sender.inFlight.length > 0,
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
      sender.pendingSelection = null;
      sender.inFlight = [];
      notifyReviewConfigSaveState();
    },
    flush: () => flushRepoSelectionSend(sender),
  };
  return sender;
}

export function getRepoSelectionSender(key: string, epoch: number): RepoSelectionSender {
  const canonical = getReviewConfigSaveSender(key, epoch);
  const existing = canonical.aux.get('repoSelection');
  if (existing !== undefined) {
    return existing as RegisteredRepoSelectionSender;
  }
  const sender = createRepoSelectionSender(epoch);
  canonical.aux.set('repoSelection', sender);
  return sender;
}

/**
 * Removes a settled save from the in-flight queue. A successful save advances
 * the confirmed server state by its own delta only, so an earlier failed delta
 * the save did not resend is never mistaken for persisted state.
 */
export function releaseRepoSelectionSave(
  sender: RepoSelectionSender,
  vars: RepoSelectionSaveVars,
  applied: boolean
): void {
  const index = sender.inFlight.findIndex(entry => entry.vars === vars);
  if (index === -1) {
    return;
  }
  const [entry] = sender.inFlight.splice(index, 1);
  if (applied && entry !== undefined && sender.serverSelection !== null) {
    sender.serverSelection = applySelectionDelta(sender.serverSelection, entry.patch);
  }
  notifyReviewConfigSaveState();
}

/**
 * Keeps the pending intent alive whenever the projected server state does not
 * match it, rescheduling a send that carries the missing selection (for example
 * an earlier save failed while a newer save was already in flight).
 */
export function reconcilePendingRepoSelection(sender: RepoSelectionSender): void {
  const pending = sender.pendingSelection;
  if (pending === null) {
    return;
  }
  const projected = projectedSelection(sender);
  if (!sameSelection(pending, projected)) {
    scheduleSend(sender);
    return;
  }
  if (sender.inFlight.length === 0) {
    sender.pendingSelection = null;
    notifyReviewConfigSaveState();
  }
}

/**
 * Drops every pending debounced send together with its armed timer.
 * `clearSessionScopedState` calls this from the account boundary.
 */
export function clearRepoSelectionSenders(): void {
  clearReviewConfigSaveAuxSlot('repoSelection');
}

export function sameSelection(
  a: (number | string)[] | null,
  b: (number | string)[] | null
): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  if (a.length !== b.length) {
    return false;
  }
  if (a === b) {
    return true;
  }
  const inB = new Set(b);
  return a.every(id => inB.has(id));
}

// Schedules the trailing-edge debounced send. The delta is computed at fire time
// from the module-level pending/server selections, so no intermediate rapid
// toggle is lost and a refetch that clobbers the optimistic cache cannot
// collapse the send to an empty delta.
export function scheduleSend(sender: RepoSelectionSender): void {
  if (sender.timer) {
    clearTimeout(sender.timer);
  }
  sender.timer = setTimeout(() => {
    sender.timer = null;
    notifyReviewConfigSaveState();
    if (!isCurrentAuthEpoch(sender.epoch)) {
      sender.pendingSelection = null;
      sender.inFlight = [];
      notifyReviewConfigSaveState();
      return;
    }
    // A sign-out attempt may abort before the epoch changes, so keep the
    // pending intent and retry after the debounce instead of dropping it.
    if (!isReviewConfigSaveEpochCurrent(sender.epoch)) {
      if (sender.pendingSelection !== null) {
        scheduleSend(sender);
      }
      return;
    }
    dispatchRepoSelectionSend(sender);
  }, REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
  notifyReviewConfigSaveState();
}
