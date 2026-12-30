/* eslint-disable max-lines -- the launch-context store owns canonical record mutations, read caching, and the restore handoff in one cohesive module */
import * as SecureStore from '@/lib/auth/secure-store';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive, subscribeSignOutActive } from '@/lib/auth/sign-out-state';
import { awaitSaveChain, chainSave } from '@/lib/hooks/save-chain';
import { PICKER_LAUNCH_CONTEXT_KEY, PICKER_RESTORE_RECORD_KEY } from '@/lib/storage-keys';

import {
  parseStoredContext,
  parseStoredRecord,
  type PickerLaunchContext,
  readRawStoredValue,
  saveUpdatedRecord,
  serializeRecord,
  type StoredPickerLaunchRecord,
  toPickerLaunchContext,
} from './picker-launch-record';

export type { AttachmentSurface, PickerLaunchContext } from './picker-launch-record';

/**
 * How long a stored launch context or restore record stays meaningful. Longer
 * than any picker interaction, short enough that a launch whose composer never
 * came back cannot reopen (or attach to) a much later start.
 */
export const PICKER_LAUNCH_CONTEXT_TTL_MS = 10 * 60 * 1000;

/**
 * How long one successful launch-context read stays cacheable. Short enough
 * that an out-of-band store change cannot outlive a single recovery sweep,
 * while a burst of mounted composers shares one SecureStore read.
 */
export const PICKER_LAUNCH_CONTEXT_READ_CACHE_TTL_MS = 1000;

type ReadState = { authEpoch: number; revision: number; launch: number };

type CachedLaunchRead = {
  authEpoch: number;
  revision: number;
  generation: number;
  value: PickerLaunchContext | null;
  expiresAt: number;
};

type LaunchReadOutcome =
  | { kind: 'value'; value: PickerLaunchContext | null }
  | { kind: 'failed' }
  | { kind: 'stale' };

type InFlightLaunchRead = {
  authEpoch: number;
  revision: number;
  generation: number;
  promise: Promise<LaunchReadOutcome>;
};

let cachedLaunchRead: CachedLaunchRead | null = null;
let inFlightLaunchRead: InFlightLaunchRead | null = null;

/**
 * Every canonical-record mutation shares sign-out's per-key chain for the key
 * and is fenced by the auth epoch captured at start plus the account-transition
 * flag, so a stale retirement or clear cannot overwrite a newer launch or
 * repopulate the key after sign-out. Failed mutations settle without blocking
 * later ones; revisions detect a consumed record that was replaced since.
 */
let recordRevision = 0;
let launchRevision = 0;
// Bumped synchronously when any canonical-record mutation is scheduled. Reads
// capture it before awaiting, and both cached and in-flight reads are fenced
// against it so a read started before a pending write cannot publish the
// pre-mutation snapshot (even when that write later fails).
let mutationGeneration = 0;

function invalidateLaunchReadCache(): void {
  cachedLaunchRead = null;
}

// Any auth-transition flag change invalidates the cached context immediately,
// even when no read runs while sign-out is active. Keep the subscription on the
// global scope so a Fast Refresh module reload tears down the previous one
// instead of stacking listeners that can never be removed.
const SIGN_OUT_INVALIDATION_SUBSCRIPTION = Symbol.for(
  'kilo.pickerLaunchContext.signOutInvalidation'
);
const globals = globalThis as Partial<Record<symbol, () => void>>;
globals[SIGN_OUT_INVALIDATION_SUBSCRIPTION]?.();
globals[SIGN_OUT_INVALIDATION_SUBSCRIPTION] = subscribeSignOutActive(() => {
  invalidateLaunchReadCache();
});

function recordWritesFenced(authEpoch: number): boolean {
  return isSignOutActive() || !isCurrentAuthEpoch(authEpoch);
}

async function enqueueRecordMutation(
  authEpoch: number,
  mutation: () => Promise<void>
): Promise<void> {
  // Invalidate when the mutation is scheduled so a read that starts behind a
  // queued write cannot return the old cached record, including when the
  // mutation later fails. Advancing the generation fences reads that were
  // already in flight when the mutation was scheduled.
  mutationGeneration += 1;
  invalidateLaunchReadCache();
  if (recordWritesFenced(authEpoch)) {
    return;
  }
  try {
    await chainSave(PICKER_LAUNCH_CONTEXT_KEY, async () => {
      if (recordWritesFenced(authEpoch)) {
        return;
      }
      await mutation();
    });
  } finally {
    // Settlement invalidates again: the write may have changed the store even
    // if a later cleanup step failed, and concurrent readers may have populated
    // the cache while the mutation was in flight.
    invalidateLaunchReadCache();
  }
}

/**
 * Persist the launching composer + account once under the canonical key before
 * the picker opens. The record carries independent `launchPending` and
 * `restorePending` flags; the legacy restore key is never written and is
 * cleared as best-effort cleanup. Any pending background retirement or clear
 * finishes first so its mutation cannot land after this write.
 */
export async function writePickerLaunchRecords(context: PickerLaunchContext): Promise<void> {
  const authEpoch = currentAuthEpoch();
  await enqueueRecordMutation(authEpoch, async () => {
    const record: StoredPickerLaunchRecord = {
      ...context,
      launchPending: true,
      restorePending: true,
    };
    await SecureStore.setItemAsync(PICKER_LAUNCH_CONTEXT_KEY, serializeRecord(record));
    recordRevision += 1;
    launchRevision += 1;
    // Retire the legacy key as best-effort cleanup behind the canonical write
    // on the same chain: do not delay the launch, but keep later mutations and
    // reads ordered behind the cleanup so they cannot observe a stale key.
    void chainSave(PICKER_LAUNCH_CONTEXT_KEY, async () => {
      try {
        await SecureStore.deleteItemAsync(PICKER_RESTORE_RECORD_KEY);
      } catch {
        // Best effort: the canonical record now owns both pending sides.
      }
    });
  });
}

async function performLaunchRead(
  authEpoch: number,
  revision: number,
  generation: number
): Promise<LaunchReadOutcome> {
  // Wait for scheduled writes/clears before reading so an older read cannot
  // publish a snapshot that a newer mutation already superseded.
  await awaitSaveChain(PICKER_LAUNCH_CONTEXT_KEY);
  if (
    isSignOutActive() ||
    !isCurrentAuthEpoch(authEpoch) ||
    recordRevision !== revision ||
    mutationGeneration !== generation
  ) {
    return { kind: 'stale' };
  }
  const result = await readRawStoredValue(PICKER_LAUNCH_CONTEXT_KEY);
  if (
    isSignOutActive() ||
    !isCurrentAuthEpoch(authEpoch) ||
    recordRevision !== revision ||
    mutationGeneration !== generation
  ) {
    return { kind: 'stale' };
  }
  if (!result.ok) {
    // A failed SecureStore read is not evidence of absence: leave it uncached
    // so the next caller retries.
    return { kind: 'failed' };
  }
  const parsed = parseStoredRecord(result.raw);
  const value = parsed?.record.launchPending ? toPickerLaunchContext(parsed.record) : null;
  cachedLaunchRead = {
    authEpoch,
    revision,
    generation,
    value,
    expiresAt: Date.now() + PICKER_LAUNCH_CONTEXT_READ_CACHE_TTL_MS,
  };
  return { kind: 'value', value };
}

/**
 * Read and parse the stored context. Returns `null` on absence or a bad shape.
 * Concurrent callers share one in-flight read, and a successful result is
 * cached for a short TTL fenced by the auth epoch and record revision.
 */
export async function readPickerLaunchContext(): Promise<PickerLaunchContext | null> {
  if (isSignOutActive()) {
    invalidateLaunchReadCache();
    return null;
  }
  const authEpoch = currentAuthEpoch();
  const revision = recordRevision;
  const generation = mutationGeneration;
  const cached = cachedLaunchRead;
  if (
    cached?.authEpoch === authEpoch &&
    cached.revision === revision &&
    cached.generation === generation
  ) {
    if (cached.expiresAt > Date.now()) {
      return cached.value;
    }
    cachedLaunchRead = null;
  }
  let flight = inFlightLaunchRead;
  if (
    !flight ||
    flight.authEpoch !== authEpoch ||
    flight.revision !== revision ||
    flight.generation !== generation
  ) {
    const promise = performLaunchRead(authEpoch, revision, generation);
    flight = { authEpoch, revision, generation, promise };
    inFlightLaunchRead = flight;
  }
  const outcome = await flight.promise;
  if (inFlightLaunchRead === flight) {
    inFlightLaunchRead = null;
  }
  if (isSignOutActive()) {
    invalidateLaunchReadCache();
    return null;
  }
  if (
    outcome.kind === 'stale' ||
    currentAuthEpoch() !== authEpoch ||
    recordRevision !== revision ||
    mutationGeneration !== generation
  ) {
    return readPickerLaunchContext();
  }
  if (outcome.kind === 'failed') {
    return null;
  }
  return outcome.value;
}

/** Test-only: clear the module-level read cache between store harnesses. */
export function _resetPickerLaunchContextReadCacheForTests(): void {
  cachedLaunchRead = null;
  inFlightLaunchRead = null;
  mutationGeneration = 0;
}

/**
 * Clear the launch side once Android recovery consumed or discarded it.
 * Leaves a still-pending restore side intact; removes the canonical record
 * only once both sides are cleared. Failures propagate so recovery retries.
 */
export async function clearPickerLaunchContext(
  expectedContext?: PickerLaunchContext
): Promise<void> {
  const authEpoch = currentAuthEpoch();
  await enqueueRecordMutation(authEpoch, async () => {
    const raw = await SecureStore.getItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
    const parsed = parseStoredRecord(raw);
    if (
      expectedContext !== undefined &&
      (!parsed || !isSameLaunch(parsed.record, expectedContext))
    ) {
      // A newer launch replaced the recovered record while recovery was
      // pending; leave that launch side intact.
      return;
    }
    if (raw === null) {
      // Absence is already the desired state; no delete I/O needed.
      return;
    }
    if (!parsed) {
      await SecureStore.deleteItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
      recordRevision += 1;
      return;
    }
    if (!parsed.record.launchPending) {
      if (!parsed.record.restorePending) {
        await SecureStore.deleteItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
        recordRevision += 1;
      }
      return;
    }
    const updated: StoredPickerLaunchRecord = {
      ...parsed.record,
      launchPending: false,
    };
    if (!updated.restorePending) {
      await SecureStore.deleteItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
      recordRevision += 1;
      return;
    }
    await SecureStore.setItemAsync(PICKER_LAUNCH_CONTEXT_KEY, serializeRecord(updated));
    recordRevision += 1;
  });
}

/**
 * Read and parse the composer record left by a launch, retiring the restore
 * side in the background. Normal starts with nothing pending never touch the
 * store; a stored record is updated best-effort without delaying the caller.
 * Older builds stored a raw context in the legacy key, which is consumed once
 * and deleted.
 */
export async function consumePickerRestoreRecord(): Promise<PickerLaunchContext | null> {
  const readState: ReadState = {
    authEpoch: currentAuthEpoch(),
    revision: recordRevision,
    launch: launchRevision,
  };
  const canonicalRead = await readRawStoredValue(PICKER_LAUNCH_CONTEXT_KEY);
  if (!canonicalRead.ok) {
    return null;
  }
  const canonicalRaw = canonicalRead.raw;
  const canonical = parseStoredRecord(canonicalRaw);
  if (canonical && !canonical.legacy && canonicalRaw !== null) {
    if (!canonical.record.restorePending) {
      return null;
    }
    startBackgroundRestoreRetirement(canonical.record, readState);
    return toPickerLaunchContext(canonical.record);
  }

  const legacyRead = await readRawStoredValue(PICKER_RESTORE_RECORD_KEY);
  if (!legacyRead.ok) {
    return null;
  }
  const legacyRaw = legacyRead.raw;
  if (legacyRaw === null) {
    return null;
  }
  const legacyContext = parseStoredContext(legacyRaw);
  if (canonical && canonical.legacy && canonicalRaw !== null && legacyContext !== null) {
    // Pre-upgrade writes stored the two keys independently, so a failed write
    // can leave one key stale beside the other. The legacy record establishes
    // restore eligibility, but prefer whichever context was launched more
    // recently (ties keep the legacy record) so an interrupted pre-upgrade
    // write can never reopen a stale composer.
    const canonicalContext = toPickerLaunchContext(canonical.record);
    const pendingContext =
      legacyContext.launchedAt >= canonicalContext.launchedAt ? legacyContext : canonicalContext;
    startBackgroundLegacyRestoreRetirement(readState, {
      canonicalRaw,
      nextRecord: {
        ...pendingContext,
        launchPending: true,
        restorePending: false,
      },
    });
    return pendingContext;
  }
  startBackgroundLegacyRestoreRetirement(readState);
  return legacyContext;
}

function isSameLaunch(left: PickerLaunchContext, right: PickerLaunchContext): boolean {
  return (
    left.userId === right.userId &&
    left.surface === right.surface &&
    left.sessionId === right.sessionId &&
    left.organizationId === right.organizationId &&
    left.launchedAt === right.launchedAt
  );
}

function startBackgroundRestoreRetirement(
  consumed: StoredPickerLaunchRecord,
  readState: ReadState
): void {
  void enqueueRecordMutation(readState.authEpoch, async () => {
    // A newer launch replaced the consumed record; retiring it would clear
    // state the new launch still owns.
    if (launchRevision !== readState.launch) {
      return;
    }
    try {
      if (recordRevision === readState.revision) {
        const updated: StoredPickerLaunchRecord = {
          ...consumed,
          restorePending: false,
        };
        await saveUpdatedRecord(updated);
        recordRevision += 1;
        return;
      }
      // Another clear changed only this launch's flags; merge with the current
      // record instead of overwriting its launch side from the old snapshot.
      const raw = await SecureStore.getItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
      const parsed = parseStoredRecord(raw);
      if (
        !parsed ||
        parsed.legacy ||
        !parsed.record.restorePending ||
        !isSameLaunch(parsed.record, consumed)
      ) {
        return;
      }
      const updated: StoredPickerLaunchRecord = {
        ...parsed.record,
        restorePending: false,
      };
      await saveUpdatedRecord(updated);
      recordRevision += 1;
    } catch {
      // Best effort: the TTL retires a record that could not be updated.
    }
  });
}

type LegacyRestoreReconcile = {
  canonicalRaw: string;
  nextRecord: StoredPickerLaunchRecord;
};

function startBackgroundLegacyRestoreRetirement(
  readState: ReadState,
  reconcile?: LegacyRestoreReconcile
): void {
  void enqueueRecordMutation(readState.authEpoch, async () => {
    try {
      if (reconcile && launchRevision === readState.launch) {
        const raw = await SecureStore.getItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
        if (raw === reconcile.canonicalRaw) {
          await saveUpdatedRecord(reconcile.nextRecord);
          recordRevision += 1;
        }
      }
      await SecureStore.deleteItemAsync(PICKER_RESTORE_RECORD_KEY);
    } catch {
      // Best effort: the TTL retires a record that could not be deleted.
    }
  });
}

/**
 * Clear the restore side once the app decided what to do with it. Leaves a
 * still-pending launch side intact and removes the canonical record once both
 * sides are cleared; the legacy restore key is deleted as cleanup.
 */
export async function clearPickerRestoreRecord(
  expectedContext?: PickerLaunchContext
): Promise<void> {
  const authEpoch = currentAuthEpoch();
  await enqueueRecordMutation(authEpoch, async () => {
    const raw = await SecureStore.getItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
    const parsed = parseStoredRecord(raw);
    if (
      parsed &&
      !parsed.legacy &&
      parsed.record.restorePending &&
      (expectedContext === undefined || isSameLaunch(parsed.record, expectedContext))
    ) {
      const updated: StoredPickerLaunchRecord = {
        ...parsed.record,
        restorePending: false,
      };
      await saveUpdatedRecord(updated);
      recordRevision += 1;
    }
    await SecureStore.deleteItemAsync(PICKER_RESTORE_RECORD_KEY);
  });
}
