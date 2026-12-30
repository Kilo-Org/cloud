/**
 * Per-key FIFO chains for activity-token mutations, plus an exclusive global
 * barrier for unkeyed mutations (scope teardowns). Mutations for one key keep
 * their registration order; distinct keys run concurrently; an unkeyed
 * mutation waits for every mutation queued before it and blocks those queued
 * after it until it settles. Split out of `delivery-registration` so that
 * module keeps room under the repo's max-lines limit.
 */

let globalTail: Promise<void> | null = null;
const keyTails = new Map<string, Promise<void>>();
const NOOP = (): void => undefined;
let mutationVersion = 0;

/**
 * Counts settled token mutations. A snapshot taken across an `await` lets a
 * later mutation check whether another one ran in the gap.
 */
export function getTokenMutationVersion(): number {
  return mutationVersion;
}

function createGate() {
  let release: () => void = NOOP;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  return { gate, release };
}

export async function enqueueTokenMutation<T>(op: () => Promise<T>, key?: string): Promise<T> {
  const previousGlobal = globalTail;
  let previousKeyTails: Promise<void>[] = [];
  let previousKey: Promise<void> | null = null;
  if (key === undefined) {
    previousKeyTails = [...keyTails.values()];
  } else {
    previousKey = keyTails.get(key) ?? null;
  }
  const { gate, release } = createGate();
  if (key === undefined) {
    globalTail = gate;
  } else {
    keyTails.set(key, gate);
  }
  // The tails are release gates, not the mutation promises; they always resolve.
  await Promise.all([previousGlobal, previousKey, ...previousKeyTails]);
  try {
    return await op();
  } finally {
    mutationVersion += 1;
    release();
    if (key === undefined) {
      if (globalTail === gate) {
        globalTail = null;
      }
    } else if (keyTails.get(key) === gate) {
      keyTails.delete(key);
    }
  }
}

/** Test-only: drop chains left behind by a previous case. */
export function resetTokenMutationQueue(): void {
  globalTail = null;
  keyTails.clear();
  mutationVersion = 0;
}
