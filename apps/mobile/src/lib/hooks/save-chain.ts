// Pure promise-sequencing helper, kept dependency-free so it can be
// vitest'd in node env without pulling in react-native/sonner transitively
// (same reasoning as session-list-cache.ts).

const inFlightSaves = new Map<string, Promise<unknown>>();

export type CoalesceSaveResult<T> = { kind: 'completed'; value: T } | { kind: 'superseded' };

type PendingCoalescedSave = {
  run: () => Promise<void>;
  supersede: () => void;
  reject: (error: unknown) => void;
};

type CoalescedSaveEntry = {
  pending: PendingCoalescedSave | null;
};

const coalescedSaves = new Map<string, CoalescedSaveEntry>();

async function awaitSettled(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch {
    // Swallow — this is only used to sequence subsequent saves, not to
    // propagate the outcome (the caller of chainSave gets the real result).
  }
}

/**
 * Runs `run` only after the previous call for the same `key` has settled
 * (resolved or rejected), so concurrent saves for the same resource never
 * race. FIFO, no dedupe/coalescing — the caller sees the real
 * resolution/rejection of their own `run`, even when an earlier chained
 * save failed. The tail is registered synchronously (before any await) so
 * back-to-back callers each chain behind the correct predecessor, and each
 * key is dropped from the map once its own tail settles.
 */
// eslint-disable-next-line typescript-eslint/require-await -- the awaits live inside the nested IIFEs so the tail is registered synchronously; see the doc comment above
export async function chainSave<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = inFlightSaves.get(key);
  const next = (async () => {
    if (previous) {
      await awaitSettled(previous);
    }
    return run();
  })();
  // eslint-disable-next-line eslint-plugin-promise/prefer-await-to-then -- tail must reference its own settled promise for the cleanup guard below; wrapping this in an awaited helper reintroduces the pre-await `set` this fix removes
  const tail: Promise<void> = awaitSettled(next).finally(() => {
    if (inFlightSaves.get(key) === tail) {
      inFlightSaves.delete(key);
    }
  });
  inFlightSaves.set(key, tail);
  return next;
}

/**
 * Resolves once the chain slot for `key` has settled, without occupying a slot
 * itself. A reader can wait for scheduled writes without letting a slow or
 * rejected read block subsequent writers.
 */
export async function awaitSaveChain(key: string): Promise<void> {
  for (;;) {
    const inFlight = inFlightSaves.get(key);
    if (!inFlight) {
      return;
    }
    // eslint-disable-next-line no-await-in-loop -- a newer chain can be registered while the current one settles
    await inFlight;
  }
}

/** Whether a save or clear is currently chained for `key`. */
export function hasInFlightSave(key: string): boolean {
  return inFlightSaves.has(key);
}

// Test-only: exposes the internal map size so tests can assert keys are
// released once their chain settles, without reaching into module internals.
export function inFlightSaveCount(): number {
  return inFlightSaves.size;
}

/**
 * Latest-wins coalescing for saves that replace a whole resource. While one
 * save for `key` is running, additional calls replace a single pending slot:
 * displaced callers resolve with `{ kind: 'superseded' }` without running
 * their callback, and the latest callback runs once the active save settles.
 * The drain loop delegates to {@link chainSave}, so coalesced saves stay
 * serialized with ordinary chainSave/awaitSaveChain users on the same key.
 */
export function coalesceSave<T>(
  key: string,
  run: () => Promise<T>
): Promise<CoalesceSaveResult<T>> {
  return new Promise<CoalesceSaveResult<T>>((resolve, reject) => {
    const pending: PendingCoalescedSave = {
      run: async () => {
        const value = await run();
        resolve({ kind: 'completed', value });
      },
      supersede: () => {
        resolve({ kind: 'superseded' });
      },
      reject,
    };
    const existing = coalescedSaves.get(key);
    if (existing) {
      const displaced = existing.pending;
      existing.pending = pending;
      if (displaced) {
        displaced.supersede();
      }
      return;
    }
    const entry: CoalescedSaveEntry = { pending };
    coalescedSaves.set(key, entry);
    void chainSave(key, async () => {
      try {
        // Each pending save must finish before the next starts so whole-resource
        // writes stay ordered on the chain key.
        while (entry.pending) {
          const current = entry.pending;
          entry.pending = null;
          try {
            // eslint-disable-next-line eslint/no-await-in-loop -- saves on one key serialize by design
            await current.run();
          } catch (error) {
            current.reject(error);
          }
        }
      } finally {
        if (coalescedSaves.get(key) === entry) {
          coalescedSaves.delete(key);
        }
      }
    });
  });
}
