/* eslint-disable max-lines -- one preference store owns load, write serialization, and pending-clear marker reconciliation */
import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  deleteAccountMetadataWithRetry,
  setAccountMetadata,
} from '@/lib/auth/account-metadata-write';
import { readStoredValueWithRetry } from '@/lib/auth/secure-store-read';
import { type StoredValueRead } from '@/lib/auth/secure-store-value';
import {
  addPendingClearKey,
  readPendingClearRegistryForKey,
  removePendingClearKey,
} from '@/lib/hooks/pending-clear-registry';
import {
  assertProtectedDataAvailable,
  isProtectedDataAvailable,
  subscribeToProtectedDataAvailable,
  whenProtectedDataAvailableWithin,
} from '@/lib/protected-data';

/**
 * How long a read waits for the keychain before treating the value as unknown:
 * a headless press handler or a background push cannot spend its budget on an
 * unlock that may not come.
 */
const LOCKED_KEYCHAIN_WAIT_MS = 1_000;

/**
 * Module-level store for a SecureStore-backed preference so every hook
 * instance (settings sheet, message list, new-session screen) shares one
 * value and one disk read. Consume via useSyncExternalStore.
 *
 * The read starts at construction, so a synchronous reader of `getRequested()`
 * with no React tree — the Android widget task, the settings registry — sees
 * the persisted value once the read settles instead of the default until some
 * subscriber mounts. A caller can await `whenLoaded()`: it waits for the read
 * in flight and returns when that read settles, so a caller never resolves
 * with the default while the value is still on its way. A keychain the device
 * holds locked past the bounded wait leaves the value unknown until the re-read
 * at the next unlock, and a caller that asks after that unlock waits for the
 * re-read rather than reading the default.
 *
 * The rendered value is the durable one: `set()` records a target, one write at
 * a time carries the latest target to disk, and the value the app shows moves
 * only when its write lands. A burst of choices therefore writes at most the
 * in-flight value plus the newest one — never a queue of stale values — and the
 * app never shows a choice the disk does not hold.
 */
export function createSecureStorePreference<T>(options: {
  key: string;
  defaultValue: T;
  parse: (raw: string | null) => T;
  serialize: (value: T) => string;
  /**
   * Reconciles a pending in-memory write with the disk value that arrives
   * after it. Only runs when a set()/clear() happened before the initial
   * load resolved; `disk` is the parsed persisted value and `pending` is the
   * in-memory value at load time.
   */
  mergeOnLoad?: (disk: T, pending: T) => T;
  /**
   * Reads the stored string. Defaults to the retrying SecureStore read, which
   * waits for and skips a locked keychain. A lock-readable item supplies the
   * widget store's gated read instead, so a background caller can reach it
   * while the device is locked and an absence is proven by the upgrade marker.
   */
  read?: () => Promise<StoredValueRead>;
}) {
  const { key, defaultValue, parse, serialize, mergeOnLoad, read } = options;
  /**
   * Whether the lock-accessible pending-clear marker may exist. Starts unknown
   * because no read has proven it absent yet; the load clears it once a marker
   * read observes no marker. A failed clear writes the marker, so that path
   * marks it possible under a new epoch, fencing any earlier marker read from
   * clearing the state after the write was attempted.
   */
  let pendingClearMarkerPossible = true;
  /** Bumped whenever a clear marks the pending-clear marker possible, so an
   *  in-flight marker read or removal cannot clear a newer possibility. */
  let pendingClearMarkerEpoch = 0;
  let value = defaultValue;

  const markPendingClearMarkerPossible = (): void => {
    pendingClearMarkerEpoch += 1;
    pendingClearMarkerPossible = true;
  };
  /**
   * Whether `value` came from storage rather than the default kept when a read
   * could not complete. A caller gating an action reads this so a default does
   * not pass for a confirmed stored choice.
   */
  let confirmed = false;
  /**
   * The newest target whose write has not been persisted yet. A second choice
   * made while one write is in flight replaces it, so superseded choices are
   * never written and an older write can never land after a newer one.
   */
  let requested: T | undefined = undefined;
  /**
   * The mutationEpoch of the newest queued target, carried into the write so a
   * landed write can tell whether it belongs to a later clear or predates it.
   */
  let requestedMutationEpoch = 0;
  /**
   * The target of the write currently on its way to disk. A read that derives
   * the next value (add to a list, flip a switch) must see it, or two changes in
   * one frame would both start from the value before the first one.
   */
  let inFlight: T | undefined = undefined;
  /**
   * The target of the persist-then-apply write while it is on disk's way.
   * `getRequested()` must keep seeing the last durable value while the write
   * runs, so a caller like the push-token locale registration is not told about
   * a language the write may still reject; `hasPendingWrite` and
   * `getPendingWriteTarget` read it.
   */
  let asyncWriteTarget: T | undefined = undefined;
  let writing = false;
  let hasLoaded = false;
  let loadSettled = false;
  // A set() or clear() before the initial load resolves must win over the
  // disk value.
  let dirty = false;
  // Whether the newest change was a clear() rather than a set(). A clear with
  // no choice after it must not merge the disk value back in even when
  // mergeOnLoad is set.
  let cleared = false;
  /**
   * The delete the latest clear() queued, and whether it landed. A read that
   * starts after a clear waits for this: until it lands the disk still holds
   * the snapshot the clear removed, and a read of that snapshot would bring the
   * cleared value back into memory and back onto disk.
   */
  let clearDeletion: Promise<boolean> | undefined = undefined;
  /**
   * Whether a retry is armed for the next unlock. One per store: a read that
   * finds the keychain locked again must not stack a second subscription.
   */
  let retryArmed = false;
  /**
   * Bumped by clear(), and by the `mergeOnLoad` reconcile that repaints the
   * value. A write that started under an earlier epoch still lands (the delete
   * queued behind it wins), but it must not repaint a value the store has
   * already moved past: the cleared default, or the merged list its own target
   * is part of.
   */
  let writeEpoch = 0;
  /**
   * Bumped by clear() and by nothing else, so a persist-then-apply write can
   * tell a reset — which discards its choice — apart from a reconcile, which
   * only repaints the value.
   */
  let clearEpoch = 0;
  /**
   * Bumped by every accepted set(), setAsync(), and clear(), so a load snapshot
   * and a clear's cleanup can tell a newer mutation began while they were in
   * flight.
   */
  let mutationEpoch = 0;
  /**
   * The highest mutationEpoch of a set()/setAsync() write that actually landed.
   * A clear's unlock retry must run when a newer write failed (it did not
   * supersede the clear) and must skip when a newer write succeeded (that write
   * owns the key and already removed the marker). Comparing against a write's
   * requested epoch keeps a pre-clear write from counting as supersession.
   */
  let persistedMutationEpoch = 0;
  /** The clear whose deletion is waiting for the next unlock, if any. */
  let pendingUnlockClear:
    | { readonly clearEpoch: number; readonly mutationEpoch: number }
    | undefined = undefined;
  let clearUnlockRelease: (() => void) | undefined = undefined;
  // The read in flight, so a caller with no React tree (the Android widget
  // task, the language apply) awaits the authoritative value instead of the
  // default. Armed per read: a locked read settles it with the value unknown,
  // and a re-read arms it again, so a caller that asks after an unlock waits
  // for that read instead of reading the default.
  let settleRead: (() => void) | undefined = undefined;
  let readInFlight: Promise<void> | undefined = undefined;
  /** Whether a disk read is in flight. One at a time: the read is what settles
   *  `whenLoaded()` and `hasLoaded`, so a second attempt must not start on top
   *  of one already running. */
  let reading = false;
  // Callers that must observe durability (tests, the language apply) await the
  // queue draining instead of polling.
  let drainWaiters: (() => void)[] = [];
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  /**
   * The newest value the app has asked for: the queued target, the target being
   * written, or the durable value. Relative edits (a list add, a switch flip)
   * start from this so two changes in one frame both survive.
   *
   * `undefined` is the "nothing pending" marker, compared explicitly: a store
   * whose value is nullable (`string | null`, the voice-input language "auto")
   * must report a requested `null` instead of falling through to the old value.
   */
  const currentRequested = (): T => {
    if (requested !== undefined) {
      return requested;
    }
    if (inFlight !== undefined) {
      return inFlight;
    }
    return value;
  };

  const releaseDrainWaiters = () => {
    if (writing || requested !== undefined) {
      return;
    }
    const released = drainWaiters;
    drainWaiters = [];
    for (const release of released) {
      release();
    }
  };
  /** Cancels an armed unlock retry whose clear is no longer the newest write. */
  const cancelArmedClearRetry = (): void => {
    pendingUnlockClear = undefined;
    const release = clearUnlockRelease;
    clearUnlockRelease = undefined;
    release?.();
  };

  /**
   * Records that a write requested at `writeMutationEpoch` landed. A later
   * write has already removed the pending-clear marker; a write that predates a
   * clear does not supersede it because it belongs to the state the clear reset.
   */
  const markWriteLanded = (writeMutationEpoch: number): void => {
    persistedMutationEpoch = Math.max(persistedMutationEpoch, writeMutationEpoch);
    if (
      pendingUnlockClear !== undefined &&
      persistedMutationEpoch > pendingUnlockClear.mutationEpoch
    ) {
      cancelArmedClearRetry();
    }
  };

  /**
   * Whether a clear's deletion still owns the key: no newer clear ran and no
   * write requested after it has landed. A failed write leaves this true so the
   * unlock retry still removes the stale disk value.
   */
  const clearStillCurrent = (clearEpochAtClear: number, mutationEpochAtClear: number): boolean =>
    clearEpoch === clearEpochAtClear && persistedMutationEpoch <= mutationEpochAtClear;

  /** Arms the settle signal for the read that is about to start. */
  const armRead = (): void => {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    readInFlight = promise;
    settleRead = () => {
      resolve(undefined);
    };
  };

  /** Releases every `whenLoaded()` caller waiting on the read that just ended. */
  const settleReadNow = (): void => {
    const settle = settleRead;
    settleRead = undefined;
    readInFlight = undefined;
    settle?.();
  };

  /** Applies a value the disk now holds. Skipped once clear() or a merge
   *  reconcile superseded it. */
  const applyPersisted = (next: T, epoch: number) => {
    if (epoch !== writeEpoch) {
      return;
    }
    /* A queued write landing does not settle `hasLoaded`: it says what the disk
       now holds, not that the list it was merged into has been read. */
    value = next;
    confirmed = true;
    emit();
  };

  /** Removes the pending-clear marker with the write it pairs with. A marker
   *  that stays behind would make the next load discard the newly written value,
   *  so the write is only treated as landed once its removal landed. Skipped
   *  once a load has proven the marker absent and no clear has marked it
   *  possible since. */
  const removePendingClearMarker = async (): Promise<void> => {
    if (!pendingClearMarkerPossible) {
      return;
    }
    const epoch = pendingClearMarkerEpoch;
    if (!(await removePendingClearKey(key))) {
      throw new Error('Could not remove pending-clear marker');
    }
    if (pendingClearMarkerEpoch === epoch) {
      pendingClearMarkerPossible = false;
    }
  };

  /**
   * Writes the current target, then the newest target if one arrived while that
   * write was in flight. One write at a time keeps the disk on the last choice;
   * replacing {@link requested} keeps superseded choices off the disk.
   */
  const drainWrites = async () => {
    if (writing) {
      return;
    }
    writing = true;
    try {
      while (requested !== undefined) {
        const target = requested;
        const targetMutationEpoch = requestedMutationEpoch;
        requested = undefined;
        requestedMutationEpoch = 0;
        inFlight = target;
        const epoch = writeEpoch;
        try {
          // eslint-disable-next-line no-await-in-loop -- one write at a time is the ordering guarantee
          await setAccountMetadata(key, serialize(target), async () => {
            await removePendingClearMarker();
            markWriteLanded(targetMutationEpoch);
          });
        } catch {
          inFlight = undefined;
          // Drop every pending choice, including one that arrived while this
          // write was in flight: the disk just refused, so retrying the newest
          // one here would only repeat the toast and could reorder choices.
          // The stored value stays the last one that landed, so the app keeps
          // showing it: the toast is the only claim the new choice failed.
          requested = undefined;
          requestedMutationEpoch = 0;
          announcingToast.error(i18n.t('common.couldNotSaveSetting'));
          if (!loadSettled && !cleared) {
            // Nothing of the user's is pending any more; let the in-flight
            // initial read describe what is actually stored.
            dirty = false;
          }
          // The requested list reverted to the durable value without a disk
          // write, so subscribers that reconcile requested state must run
          // again and follow the value the store actually kept.
          emit();
          break;
        }
        applyPersisted(target, epoch);
        inFlight = undefined;
      }
    } finally {
      writing = false;
      releaseDrainWaiters();
    }
  };

  const whenPersisted = async (): Promise<void> => {
    if (!writing && requested === undefined) {
      return;
    }
    await new Promise<void>(resolve => {
      drainWaiters.push(resolve);
    });
  };

  /**
   * Arms one retry for the next unlock and releases it when it fires. The retry
   * is a subscription, not a one-shot waiter: an unlock that lands after the
   * read gave up is still observed, so a store whose value is unknown cannot
   * sit on a promise nothing resolves. One per store.
   *
   * Armed after any locked read, including one a `clear()` superseded: the value
   * stays unknown until a read sees the disk, and every
   * `useSyncExternalStore(…, getHasLoaded)` consumer stays in its loading state
   * until it does. A read that starts after the clear describes what the clear
   * left, and `load()` fences a snapshot taken before it.
   */
  const armRetryOnUnlock = (): void => {
    if (retryArmed || hasLoaded) {
      return;
    }
    retryArmed = true;
    const release = subscribeToProtectedDataAvailable(() => {
      if (!retryArmed) {
        return;
      }
      retryArmed = false;
      release();
      // A read already running saw the same unlock and settles the store; the
      // JS thread cannot interleave an unlock between the failed read and this
      // subscription, so the subscription always starts from a locked state.
      if (!reading) {
        void load();
      }
    });
  };

  type ClearDeletionOutcome =
    | { readonly status: 'landed' }
    | {
        readonly status: 'failed';
        readonly needsUnlockRetry: boolean;
        readonly markerMissing: boolean;
      }
    | { readonly status: 'skipped' };

  /**
   * Deletes the preference key and reconciles its pending-clear marker in the
   * same per-key chain slot. A failed delete always writes the lock-accessible
   * marker; a later write that lands removes it, so a write that also failed
   * leaves the prior value protected across restart. `shouldDelete` runs inside
   * the chain slot so a clear or write queued ahead of the delete decides
   * whether this deletion still owns the key.
   */
  const deleteWithClearMarker = async (
    shouldDelete: () => boolean
  ): Promise<ClearDeletionOutcome> => {
    const failure = { whileUnavailable: false, markerRecorded: true };
    try {
      const outcome = await deleteAccountMetadataWithRetry(
        key,
        async landed => {
          if (landed) {
            await removePendingClearMarker();
          } else {
            // Capture the lock state before awaiting the marker write: an
            // unlock during that write still needs the deletion retried.
            failure.whileUnavailable = !isProtectedDataAvailable();
            markPendingClearMarkerPossible();
            failure.markerRecorded = await addPendingClearKey(key);
          }
        },
        shouldDelete
      );
      return outcome === 'landed' ? { status: 'landed' } : { status: 'skipped' };
    } catch {
      return {
        status: 'failed',
        needsUnlockRetry: failure.whileUnavailable || !isProtectedDataAvailable(),
        markerMissing: !failure.markerRecorded,
      };
    }
  };

  /**
   * Arms one unlock retry for a clear whose key deletion failed while protected
   * data was unavailable. A newer clear replaces the pending token; a newer
   * write that lands cancels it through markWriteLanded.
   */
  const armClearRetryOnUnlock = (clearEpochAtClear: number, mutationEpochAtClear: number): void => {
    pendingUnlockClear = {
      clearEpoch: clearEpochAtClear,
      mutationEpoch: mutationEpochAtClear,
    };
    if (clearUnlockRelease !== undefined) {
      return;
    }
    const release = subscribeToProtectedDataAvailable(() => {
      if (clearUnlockRelease !== release) {
        return;
      }
      clearUnlockRelease = undefined;
      release();
      const pending = pendingUnlockClear;
      pendingUnlockClear = undefined;
      if (pending === undefined) {
        return;
      }
      void retryClearDeletion(pending.clearEpoch, pending.mutationEpoch);
    });
    clearUnlockRelease = release;
  };

  /**
   * Retries a clear's key deletion in-process after a locked failure. An unlock
   * that lands while the marker write is settling runs the delete now instead
   * of waiting for a transition that already passed.
   */
  const retryClearDeletion = (
    clearEpochAtClear: number,
    mutationEpochAtClear: number,
    alreadyRetried = false
  ): Promise<boolean> => {
    const retry = (async (): Promise<boolean> => {
      const result = await deleteWithClearMarker(() =>
        clearStillCurrent(clearEpochAtClear, mutationEpochAtClear)
      );
      if (result.status === 'landed') {
        return true;
      }
      if (
        result.status !== 'failed' ||
        !clearStillCurrent(clearEpochAtClear, mutationEpochAtClear)
      ) {
        return false;
      }
      if (!isProtectedDataAvailable()) {
        // The keychain is still locked, so wait for the next unlock to finish
        // the deletion or record its marker.
        armClearRetryOnUnlock(clearEpochAtClear, mutationEpochAtClear);
        return false;
      }
      if (!result.needsUnlockRetry && !result.markerMissing) {
        return false;
      }
      if (!result.needsUnlockRetry && alreadyRetried) {
        // Both the delete and its marker write were refused while unlocked:
        // retry once now rather than arming a transition that already passed,
        // then stop to avoid repeating the same pair of failures forever.
        return false;
      }
      // Protected data is available, so run the deletion now instead of
      // waiting for an unlock transition that already happened or never comes.
      return retryClearDeletion(clearEpochAtClear, mutationEpochAtClear, true);
    })();
    clearDeletion = retry;
    return retry;
  };

  const load = async () => {
    if (reading) {
      // Wait for the read already in flight so a caller such as refresh() only
      // settles once that read's value (or failure) has landed.
      await readInFlight;
      return;
    }
    reading = true;
    armRead();
    // A clear() or mutation that runs after this read starts must win over the
    // bytes it returns, so the read remembers the epochs it began under.
    const loadEpoch = clearEpoch;
    const loadMutationEpoch = mutationEpoch;
    const loadMarkerEpoch = pendingClearMarkerEpoch;
    // The read starts at module evaluation, which a background push or a
    // resumed timer can reach while iOS still holds the keychain locked. A
    // locked keychain is not an absent value, so wait for unlock instead of
    // latching the default for the rest of the process. While the data is
    // available the check is synchronous, so the read still starts in the
    // construction turn, and the wait is bounded so a headless caller settles.
    if (read === undefined && !isProtectedDataAvailable()) {
      await whenProtectedDataAvailableWithin(LOCKED_KEYCHAIN_WAIT_MS);
    }
    // Read after the wait: a clear() that ran meanwhile queued a delete this
    // read must observe and await.
    const deletion = clearDeletion;
    // Set when the keychain was still locked, so the value is unknown rather
    // than absent and this read cannot report it as read.
    let locked = false;
    try {
      // The bounded wait can end with the device still locked. The default read
      // must not run against it: the refusal would leave the value unknown,
      // which the catch below handles like any other locked attempt. A
      // lock-readable item attempts its own class-ruled read instead.
      if (read === undefined) {
        assertProtectedDataAvailable();
      }
      if (deletion && !(await deletion)) {
        // The delete a clear() queued never landed, so the disk still holds the
        // snapshot that clear removed. The clear wins: drop it.
        if (!isProtectedDataAvailable()) {
          locked = true;
          armRetryOnUnlock();
        }
        return;
      }
      let raw: string | null = null;
      // Start both reads in the construction turn, value first for callers
      // that mock the store call sequence: the marker snapshot must predate any
      // set() that lands while the value read is in flight, or a newer write
      // could remove the marker before this load ever sees it.
      let rawRead: Promise<string | null> | undefined = undefined;
      if (read === undefined) {
        rawRead = readStoredValueWithRetry(key);
      }
      const markerRead = readPendingClearRegistryForKey(key);
      if (rawRead !== undefined) {
        raw = await rawRead;
      } else if (read !== undefined) {
        const stored = await read();
        if (stored.status === 'unreadable') {
          // A lock-readable item can still be unknown: the keychain refused the
          // read, or no upgrade marker vouches for an absent record. Keep the
          // default without claiming it was read.
          if (!isProtectedDataAvailable()) {
            locked = true;
            armRetryOnUnlock();
          }
          return;
        }
        raw = stored.value;
      }
      const marker = await markerRead;
      if (marker.status === 'value') {
        if (marker.keys.has(key)) {
          pendingClearMarkerPossible = true;
        } else if (pendingClearMarkerEpoch === loadMarkerEpoch) {
          pendingClearMarkerPossible = false;
        }
      }
      if (clearEpoch !== loadEpoch) {
        // A clear() ran while this read was out. Its snapshot belongs to the
        // state that clear reset, so neither branch below may apply it, even
        // when a set() has re-opened the merge path since.
        return;
      }
      if (marker.status === 'unreadable') {
        // The marker could not be read, so the disk value cannot be trusted:
        // fail closed without exposing it.
        if (!isProtectedDataAvailable()) {
          locked = true;
          armRetryOnUnlock();
        }
        return;
      }
      if (marker.retried && mutationEpoch !== loadMutationEpoch) {
        // The retried marker read may have resolved after a newer write
        // removed the marker, so its snapshot no longer vouches for the raw
        // value read before that write. Leave the snapshot unapplied instead
        // of applying or merging it.
        return;
      }
      if (marker.keys.has(key)) {
        // A clear() failed to delete this key. Never expose or merge the stale
        // value; when a newer mutation superseded the clear, that mutation owns
        // the key and removes the marker once its write lands.
        const superseded = (): boolean =>
          clearEpoch !== loadEpoch ||
          (dirty && !cleared) ||
          asyncWriteTarget !== undefined ||
          mutationEpoch !== loadMutationEpoch;
        if (superseded()) {
          return;
        }
        let cleanup = await deleteWithClearMarker(() => !superseded());
        let retriedCleanupWhileUnlocked = false;
        while (
          cleanup.status === 'failed' &&
          isProtectedDataAvailable() &&
          !superseded() &&
          (cleanup.needsUnlockRetry || (cleanup.markerMissing && !retriedCleanupWhileUnlocked))
        ) {
          // Protected data is available, so the deletion the clear owed has to
          // run now instead of waiting for a transition that already passed.
          retriedCleanupWhileUnlocked = true;
          // eslint-disable-next-line no-await-in-loop -- one retry after an unlock or a missing marker
          cleanup = await deleteWithClearMarker(() => !superseded());
        }
        if (superseded()) {
          return;
        }
        if (cleanup.status === 'skipped') {
          return;
        }
        if (
          cleanup.status === 'failed' &&
          cleanup.needsUnlockRetry &&
          !isProtectedDataAvailable()
        ) {
          locked = true;
          armRetryOnUnlock();
          return;
        }
        value = parse(null);
        confirmed = cleanup.status === 'landed';
        return;
      }
      if (!dirty) {
        value = parse(raw);
        confirmed = true;
      } else if (cleared) {
        // A read that began after clear() and saw its delete land describes the
        // cleared state: confirm the default so a later sign-in in this process
        // can read the switch again instead of staying unconfirmed forever.
        confirmed = true;
      } else if (mergeOnLoad) {
        // The disk value and the choice made before the read settled are both
        // real entries, so the merge is applied at once: it already contains
        // everything the disk holds. The write that raced the read is
        // superseded here (its own value is inside the merge), so it must not
        // paint over the merged value; the write queued below reconciles the
        // disk with the merged list.
        const pendingBeforeLoad = currentRequested();
        writeEpoch += 1;
        inFlight = undefined;
        value = mergeOnLoad(parse(raw), pendingBeforeLoad);
        confirmed = true;
        emit();
        requested = value;
        requestedMutationEpoch = mutationEpoch;
        void drainWrites();
      }
    } catch {
      if (!isProtectedDataAvailable()) {
        // The device stayed locked for the whole bound, or locked again before
        // the read could land. The value is unknown, not absent: nothing may
        // claim it loaded, but `whenLoaded()` still settles so a headless
        // caller returns. A `clear()` that ran meanwhile owns the disk without
        // stopping the retry: `load()` fences its snapshot with the epoch it
        // began under, so the re-read describes what the clear left.
        locked = true;
        armRetryOnUnlock();
      }
      // Keep the default on a read failure — this runs at construction, before
      // the user has done anything, so there's nothing actionable to tell them.
      // The SecureStore read path already reports that rejection once: a second
      // record here would only duplicate it.
    } finally {
      if (!locked) {
        // Only a read that saw the disk settles the store: an unknown value is
        // still described by the re-read at unlock, and a write that fails
        // meanwhile must let that read report what is stored.
        loadSettled = true;
        hasLoaded = true;
      }
      reading = false;
      settleReadNow();
      emit();
    }
  };

  /**
   * Deletes the stored value, retrying a transient refusal so the removed value
   * converges off the disk, and reports whether the delete landed, so a read
   * that starts after a clear() knows whether the disk can still hold the
   * snapshot the clear removed.
   */
  const remove = async (
    clearEpochAtClear: number,
    mutationEpochAtClear: number
  ): Promise<boolean> => {
    const result = await deleteWithClearMarker(() =>
      clearStillCurrent(clearEpochAtClear, mutationEpochAtClear)
    );
    if (result.status === 'landed') {
      return true;
    }
    if (result.status !== 'failed' || !clearStillCurrent(clearEpochAtClear, mutationEpochAtClear)) {
      return false;
    }
    if (!isProtectedDataAvailable()) {
      // The keychain is still locked, so wait for the next unlock to finish
      // the deletion or record its marker.
      armClearRetryOnUnlock(clearEpochAtClear, mutationEpochAtClear);
      return false;
    }
    if (!result.needsUnlockRetry && !result.markerMissing) {
      return false;
    }
    // Protected data is available, so retry the deletion now rather than
    // waiting for an unlock transition that already happened or never comes.
    return retryClearDeletion(clearEpochAtClear, mutationEpochAtClear, true);
  };

  // The read starts here, at construction, so a synchronous reader with no
  // React tree (the Android widget task, the settings registry) sees the
  // persisted value once the read settles instead of the default until some
  // subscriber mounts.
  void load();

  return {
    /**
     * Awaits the read in flight, so a caller returns only once the store knows
     * what the disk holds. With no read in flight it returns at once: a lock
     * that outlasts the bounded wait leaves the value unknown, not absent, and a
     * headless caller must still return.
     */
    whenLoaded: async () => void (await readInFlight),
    /** Re-reads when the last one did not confirm a value, e.g. a proof that
     *  landed after the first attempt. */
    refresh: async () => {
      if (!confirmed) {
        await load();
      }
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: () => value,
    getHasLoaded: () => hasLoaded,
    /** Whether `get()` reflects a value read from or written to storage. */
    getIsConfirmed: () => confirmed,
    /**
     * The value the next relative change starts from: the newest requested
     * target (or the one being written) while a write is pending, otherwise the
     * durable value. Toggles and list edits read this so rapid changes each
     * build on the state the person last asked for, not a render that a pending
     * write has not reached yet.
     */
    getRequested: currentRequested,
    set: (next: T) => {
      mutationEpoch += 1;
      requested = next;
      requestedMutationEpoch = mutationEpoch;
      dirty = true;
      cleared = false;
      void drainWrites();
    },
    /** Resolves once every requested value has been written or dropped. */
    whenPersisted,
    /** Resolves once the delete queued by the latest clear() has settled. */
    whenCleared: async () => void (await clearDeletion),
    /**
     * Resolves once the delete queued by the latest clear() has landed, and
     * rejects when the stored value could not be removed.
     */
    whenClearedStrict: async () => {
      if (!(await clearDeletion)) {
        throw new Error('The stored value could not be cleared');
      }
    },
    /**
     * Whether a choice is queued or on its way to disk. The language follow
     * reads this to admit a device change only when no manual pick is
     * in flight: a pick applies in memory before its write lands, so
     * `getRequested()` alone misses the window where a pick has changed
     * the active language but the preference still reads the old one. The
     * persist-then-apply write is surfaced through its own flag here, which
     * leaves `getRequested()` semantics unchanged for every other reader.
     */
    hasPendingWrite: () =>
      requested !== undefined || inFlight !== undefined || asyncWriteTarget !== undefined,
    /**
     * The choice whose persist-then-apply write is on disk's way, or undefined.
     * The language follow's restore reads this: `getRequested()` deliberately
     * keeps reporting the durable value while the write runs, so the only place
     * the still-unpersisted pick lives is here.
     */
    getPendingWriteTarget: (): T | undefined => asyncWriteTarget,
    /**
     * Persist-then-apply write for callers that must not change memory on a
     * failed disk write (e.g. language apply). Writes disk first; on success
     * updates memory and emits, returning true. On failure shows the existing
     * toast, leaves memory unchanged, and returns false. `toastLng` pins the
     * toast language when the caller already switched the active language.
     *
     * A `clear()` that runs during either wait supersedes the choice: a write
     * that has not started is skipped, the value is never applied, and the call
     * returns false without a toast, because nothing failed — the value was
     * reset on purpose. A write already handed to the store cannot be recalled.
     */
    setAsync: async (next: T, toastLng?: string): Promise<boolean> => {
      if (!isProtectedDataAvailable()) {
        // Nothing can reach the keychain while protected data is unavailable.
        // Return before recording a mutation: a write that never started must
        // not supersede an armed clear retry or its durable marker.
        return false;
      }
      // The fence `clear()` sets for a write already on its way to disk. A
      // sign-out during either await below reset this preference, and this
      // choice belongs to the account that just left: it must not land on disk
      // (when it has not started yet) and must not repaint memory afterwards.
      const epoch = clearEpoch;
      mutationEpoch += 1;
      const mutation = mutationEpoch;
      // The write is the pick's whole file: the target is visible to a racing
      // reader (the device-language follow) from the moment the write is
      // asked, not only once it reaches the disk helper. `drainWrites` sets
      // the same in-flight field for a queued `set()` write. A failed write
      // keeps the memory value — the caller rolls its own apply back.
      asyncWriteTarget = next;
      await whenPersisted();
      if (epoch !== clearEpoch) {
        return false;
      }
      try {
        await setAccountMetadata(key, serialize(next), async () => {
          await removePendingClearMarker();
          markWriteLanded(mutation);
        });
      } catch {
        // A superseded choice is not a save failure, so it does not toast: the
        // reset already explains why the value is gone.
        if (epoch === clearEpoch) {
          announcingToast.error(
            toastLng
              ? i18n.t('common.couldNotSaveSetting', { lng: toastLng })
              : i18n.t('common.couldNotSaveSetting')
          );
        }
        return false;
      } finally {
        if (asyncWriteTarget === next) {
          asyncWriteTarget = undefined;
        }
      }
      if (epoch !== clearEpoch) {
        return false;
      }
      value = next;
      dirty = true;
      hasLoaded = true;
      confirmed = true;
      emit();
      return true;
    },
    /** Reset memory and disk (e.g. on sign-out). */
    clear: () => {
      // A write already on its way to disk must not repaint the value this
      // clear resets; the delete it queues behind still removes the entry.
      writeEpoch += 1;
      clearEpoch += 1;
      mutationEpoch += 1;
      cancelArmedClearRetry();
      requested = undefined;
      requestedMutationEpoch = 0;
      inFlight = undefined;
      asyncWriteTarget = undefined;
      value = defaultValue;
      confirmed = false;
      // Keep dirty set so an in-flight initial read does not restore the old
      // value after sign-out.
      dirty = true;
      // A clear before the initial load resolves must still win, even with
      // mergeOnLoad set.
      cleared = true;
      // Recorded before emit() and before clear() returns, so a read waits for
      // the delete instead of reading the snapshot this clear removed: until
      // the delete lands, the disk still holds it.
      // remove() never rejects, so holding it is safe.
      clearDeletion = remove(clearEpoch, mutationEpoch);
      emit();
      releaseDrainWaiters();
    },
  };
}
