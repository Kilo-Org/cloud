import {
  clearReviewConfigSaveSenders,
  getReviewConfigSaveSender,
  isReviewConfigSaveEpochCurrent,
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

export type RepoSelectionSender = {
  timer: ReturnType<typeof setTimeout> | null;
  // The latest user-intended selection. Null means no toggle is pending.
  pendingSelection: (number | string)[] | null;
  // The last server-confirmed selection. Null means the server state is not
  // yet known (no toggle and no refetch have synced it).
  serverSelection: (number | string)[] | null;
  // The mutation trigger of the hook instance that currently owns this key.
  mutate: ((vars: RepoSelectionSaveVars) => void) | null;
  // The async mutation trigger, when available, used to await a flush.
  mutateAsync?: ((vars: RepoSelectionSaveVars) => Promise<void>) | null;
  // The auth epoch this sender's selections belong to.
  epoch: number;
};

type RegisteredRepoSelectionSender = RepoSelectionSender & ReviewConfigSaveAuxSlot;

function buildRepoSelectionVars(sender: RepoSelectionSender): RepoSelectionSaveVars | null {
  if (!isReviewConfigSaveEpochCurrent(sender.epoch)) {
    sender.pendingSelection = null;
    return null;
  }
  const pending = sender.pendingSelection;
  if (pending === null) {
    return null;
  }
  const server = sender.serverSelection ?? [];
  const serverSet = new Set(server);
  const pendingSet = new Set(pending);
  const add = pending.filter(id => !serverSet.has(id));
  const remove = server.filter(id => !pendingSet.has(id));
  if (add.length === 0 && remove.length === 0) {
    // The intent now equals the server state, so nothing is left to send.
    // Clear it so a later refetch does not mistake it for live user intent.
    sender.pendingSelection = null;
    return null;
  }
  return { add, remove, optimisticSelection: pending, authEpoch: sender.epoch };
}

function dispatchRepoSelectionSend(sender: RepoSelectionSender): RepoSelectionSaveVars | null {
  const vars = buildRepoSelectionVars(sender);
  if (vars === null) {
    return null;
  }
  sender.mutate?.(vars);
  return vars;
}

function flushRepoSelectionSend(sender: RepoSelectionSender): Promise<void> | null {
  if (sender.timer !== null) {
    clearTimeout(sender.timer);
    sender.timer = null;
  }
  const vars = buildRepoSelectionVars(sender);
  if (vars === null) {
    return null;
  }
  if (sender.mutateAsync != null) {
    const mutateAsync = sender.mutateAsync;
    return (async () => {
      try {
        await mutateAsync(vars);
      } catch {
        // The save mutation reports its own failure and rolls back its baseline.
      }
    })();
  }
  if (sender.mutate === null) {
    return null;
  }
  sender.mutate(vars);
  return Promise.resolve();
}

function createRepoSelectionSender(epoch: number): RegisteredRepoSelectionSender {
  const sender: RegisteredRepoSelectionSender = {
    timer: null,
    pendingSelection: null,
    serverSelection: null,
    mutate: null,
    mutateAsync: null,
    epoch,
    isIdle: () => sender.timer === null && sender.pendingSelection === null,
    hasPending: () => sender.timer !== null || sender.pendingSelection !== null,
    clearTimer: () => {
      if (sender.timer !== null) {
        clearTimeout(sender.timer);
        sender.timer = null;
      }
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
 * Drops every pending debounced send together with its armed timer.
 * `clearSessionScopedState` calls this from the account boundary.
 */
export function clearRepoSelectionSenders(): void {
  clearReviewConfigSaveSenders();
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
    dispatchRepoSelectionSend(sender);
  }, REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
}
