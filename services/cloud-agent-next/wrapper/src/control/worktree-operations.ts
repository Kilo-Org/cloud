type DirectoryState = {
  deleting: boolean;
  operations: Set<Promise<unknown>>;
  rewriteActive: boolean;
  rewriteQueue: Promise<unknown> | undefined;
  autoCommitQueue: Promise<void> | undefined;
};

const directoryStates = new Map<string, DirectoryState>();

function getDirectoryState(directory: string): DirectoryState {
  let state = directoryStates.get(directory);
  if (state === undefined) {
    state = {
      deleting: false,
      operations: new Set(),
      rewriteActive: false,
      rewriteQueue: undefined,
      autoCommitQueue: undefined,
    };
    directoryStates.set(directory, state);
  }
  return state;
}

function pruneDirectoryState(directory: string, state: DirectoryState): void {
  if (state.deleting) return;
  if (
    state.operations.size === 0 &&
    !state.rewriteActive &&
    state.rewriteQueue === undefined &&
    state.autoCommitQueue === undefined &&
    directoryStates.get(directory) === state
  ) {
    directoryStates.delete(directory);
  }
}

export class WorktreeDeletingError extends Error {
  constructor() {
    super('worktree_deleting');
    this.name = 'WorktreeDeletingError';
  }
}

export function assertDirectoryActive(directory: string): void {
  if (directoryStates.get(directory)?.deleting === true) throw new WorktreeDeletingError();
}

export function runDirectoryOperation<T>(
  directory: string,
  operation: () => Promise<T>
): Promise<T> {
  const existing = directoryStates.get(directory);
  if (existing?.deleting === true) return Promise.reject(new WorktreeDeletingError());
  const state = existing ?? getDirectoryState(directory);
  const pending = Promise.resolve().then(() => {
    if (state.deleting) throw new WorktreeDeletingError();
    return operation();
  });
  state.operations.add(pending);
  return pending.finally(() => {
    state.operations.delete(pending);
    pruneDirectoryState(directory, state);
  });
}

/**
 * True while a branch rewrite owns a directory. Prompt admission parks new
 * prompts instead of dispatching them while this is set, so a Sync/Restack and
 * a new turn can never rewrite and read the same checkout concurrently.
 */
export function isDirectoryRewriteActive(directory: string): boolean {
  return directoryStates.get(directory)?.rewriteActive === true;
}

/**
 * Serialize a branch rewrite per directory and hold the directory against prompt
 * admission until it finishes. Rewrites for one directory queue behind each
 * other; a pending rewrite still blocks new prompts.
 */
export function runDirectoryRewrite<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  const state = getDirectoryState(directory);
  state.rewriteActive = true;
  const previous = state.rewriteQueue ?? Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(() => runDirectoryOperation(directory, operation));
  const tracked = current.finally(() => {
    if (state.rewriteQueue === tracked) {
      state.rewriteQueue = undefined;
      state.rewriteActive = false;
      pruneDirectoryState(directory, state);
    }
  });
  state.rewriteQueue = tracked;
  return tracked;
}

/**
 * Serialize an auto-commit per directory inside the shared directory lifecycle.
 * The directory is fenced while the commit runs, and a queued commit is rejected
 * if deletion starts before its turn.
 */
export function runDirectoryAutoCommit<T>(
  directory: string,
  operation: (previous: Promise<void>) => Promise<T>
): Promise<T> {
  const existing = directoryStates.get(directory);
  if (existing?.deleting === true) return Promise.reject(new WorktreeDeletingError());
  const state = existing ?? getDirectoryState(directory);
  const previousTurn = state.autoCommitQueue ?? Promise.resolve();
  const previous = previousTurn.then(() => {
    if (state.deleting) throw new WorktreeDeletingError();
  });
  // A caller that returns before awaiting `previous` (for example an aborted
  // commit) must not leave a deletion-fence rejection unhandled. Attaching a
  // handler marks it observed without changing what awaiting callers observe.
  void previous.catch(() => {});
  const released = Promise.withResolvers<void>();
  const active = released.promise;
  state.operations.add(active);
  const current = previousTurn
    .then(() => active)
    .finally(() => {
      if (state.autoCommitQueue === current) state.autoCommitQueue = undefined;
      pruneDirectoryState(directory, state);
    });
  state.autoCommitQueue = current;
  return Promise.resolve()
    .then(() => operation(previous))
    .finally(() => {
      state.operations.delete(active);
      released.resolve();
      pruneDirectoryState(directory, state);
    });
}

export async function fenceDirectoryOperations(directory: string): Promise<void> {
  const state = getDirectoryState(directory);
  state.deleting = true;
  await Promise.allSettled([...state.operations]);
}

export function resetDirectoryOperationState(): void {
  directoryStates.clear();
}
