import { File, Paths } from 'expo-file-system';

/**
 * PostHog SDK storage files. Verified in posthog-react-native 4.59.0
 * `dist/storage.js`: `EVENTS_STORAGE_FILE` and `LOGS_STORAGE_FILE`.
 * The key argument to `getItem`/`setItem` is the file name.
 */
const POSTHOG_STORAGE_FILES = ['.posthog-rn.json', '.posthog-rn-logs.json'] as const;

/**
 * PostHogCustomStorage backed by `Paths.cache`. iOS Caches is not exposed by
 * UIFileSharingEnabled and is not backed up, so telemetry data stays outside
 * the user-browsable Documents container.
 *
 * Tradeoff: iOS can evict Caches under storage pressure. The cost is a lost
 * queued-event batch and a reset anonymous id, which is acceptable for optional
 * analytics and strictly better than leaving identified telemetry in a
 * user-browsable directory.
 *
 * Do not use `persistence: 'memory'` — Application Installed and Application
 * Updated events do not work with it (SDK docs).
 */

// ---- seal ----

let sealed = false;
/**
 * Bumped on every seal. Pending async writes and reads capture the epoch at
 * call time and abandon disk I/O once it changes, so a late continuation from
 * a previous epoch cannot touch the file system after a seal/purge cycle.
 */
let epoch = 0;

type PendingWrite = {
  readonly value: string;
  readonly epoch: number;
  /** Purge that was draining when this write was issued, if any. */
  readonly barrier: Promise<void> | null;
};

type KeyWriteState = {
  pending: PendingWrite | null;
  worker: Promise<void> | null;
};

const keyWriteStates = new Map<string, KeyWriteState>();
/** Actual file.write promises currently running, drained by purge before deletes. */
const inFlightWrites = new Set<Promise<void>>();
/** Latest purge that has not finished deleting yet; new writes/reads wait on it. */
let activePurge: Promise<void> | null = null;

/** Seal the storage so the SDK cannot write through it. Synchronously drops
 *  queued writes; a sealed `setItem` returns immediately and a sealed `getItem`
 *  returns `null`. */
export function sealPostHogStorage(): void {
  sealed = true;
  epoch += 1;
  for (const state of keyWriteStates.values()) {
    state.pending = null;
  }
}

/** Unseal the storage so a new SDK instance can persist again. */
export function unsealPostHogStorage(): void {
  sealed = false;
}

/** Read the live seal flag without letting TypeScript narrow it across awaits. */
function isSealed(): boolean {
  return sealed;
}

// ---- custom storage ----

function keyWriteState(key: string): KeyWriteState {
  let state = keyWriteStates.get(key);
  if (!state) {
    state = { pending: null, worker: null };
    keyWriteStates.set(key, state);
  }
  return state;
}

/**
 * Serialize writes for one key, coalescing bursts to the latest pending
 * snapshot. Waits for any purge barrier captured when the snapshot was queued
 * before creating the file or calling async `file.write`.
 */
async function drainKeyWrites(key: string, state: KeyWriteState): Promise<void> {
  try {
    while (state.pending) {
      const { value, epoch: writeEpoch, barrier } = state.pending;
      state.pending = null;
      if (barrier) {
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- serialized per key
          await barrier;
        } catch {
          // purge is best effort; proceed after it settles.
        }
      }
      // Drop the snapshot if storage was sealed or the epoch changed, and skip
      // an intermediate snapshot superseded by a newer one for the same epoch.
      const newerPending = state.pending as PendingWrite | null;
      const superseded = newerPending?.epoch === writeEpoch;
      if (!isSealed() && epoch === writeEpoch && !superseded) {
        const write = (async () => {
          try {
            const file = new File(Paths.cache, key);
            await file.write(value);
          } catch {
            // best-effort persistence — a failed write is lost queued events,
            // which is acceptable for optional analytics.
          }
        })();
        inFlightWrites.add(write);
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- writes for a key serialize
          await write;
        } finally {
          inFlightWrites.delete(write);
        }
      }
    }
  } finally {
    state.worker = null;
  }
}

export const posthogCustomStorage = {
  async getItem(key: string): Promise<string | null> {
    if (isSealed()) {
      return null;
    }
    const callEpoch = epoch;
    const barrier = activePurge;
    if (barrier) {
      try {
        await barrier;
      } catch {
        // purge is best effort
      }
    }
    if (isSealed() || epoch !== callEpoch) {
      return null;
    }
    let worker = keyWriteStates.get(key)?.worker;
    while (worker) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- wait for the key's write chain
        await worker;
      } catch {
        // write workers never reject, but stay best effort if one does.
      }
      if (isSealed() || epoch !== callEpoch) {
        return null;
      }
      worker = keyWriteStates.get(key)?.worker;
    }
    try {
      const file = new File(Paths.cache, key);
      if (!file.exists) {
        return null;
      }
      const content = await file.text();
      if (isSealed() || epoch !== callEpoch) {
        return null;
      }
      return content;
    } catch {
      return null;
    }
  },

  setItem(key: string, value: string): void {
    if (sealed) {
      return;
    }
    const state = keyWriteState(key);
    state.pending = { value, epoch, barrier: activePurge };
    state.worker ??= drainKeyWrites(key, state);
  },
};

// ---- purge ----

/**
 * Delete both PostHog storage files from the Caches and legacy Documents
 * directories. Must be called only after `sealPostHogStorage()` — the SDK
 * persists through a 100 ms debounce (`PERSIST_DEBOUNCE_MS` in
 * `dist/storage.js`), so a write scheduled before the purge can recreate a
 * file after this function deletes it. Sealing the sink first makes that
 * structurally impossible, and awaiting in-flight async writes before deleting
 * keeps a late write completion from recreating the files.
 */
export async function purgePostHogPersistence(): Promise<void> {
  if (!sealed) {
    return;
  }

  const run = (async () => {
    while (inFlightWrites.size > 0) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- drain all pre-seal writes
      await Promise.all(inFlightWrites);
    }

    for (const name of POSTHOG_STORAGE_FILES) {
      for (const base of [Paths.cache, Paths.document]) {
        try {
          const file = new File(base, name);
          if (file.exists) {
            file.delete();
          }
        } catch {
          // file-not-found and permission edge cases are expected;
          // do not let a stale file handle crash the teardown.
        }
      }
    }
  })();

  activePurge = run;
  try {
    await run;
  } finally {
    if (activePurge === run) {
      activePurge = null;
    }
  }
}

// ---- test reset ----

export function resetPostHogStorageForTests(): void {
  sealed = false;
  epoch += 1;
  for (const state of keyWriteStates.values()) {
    state.pending = null;
  }
  keyWriteStates.clear();
  inFlightWrites.clear();
  activePurge = null;
}
