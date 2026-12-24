package expo.modules.kilosystemsearch

import java.util.Collections

/**
 * The persisted shape of the index ledger: the `id -> fingerprint` snapshot
 * and the wall-clock instant it was last hydrated or reconciled.
 */
internal data class LedgerSnapshot(
  val fingerprints: Map<String, String>,
  val updatedAtMs: Long,
)

/**
 * The durable half of [FingerprintLedger], so the ledger stays free of
 * Android types and can be exercised as plain Kotlin.
 */
internal interface FingerprintLedgerStore {
  /** The persisted snapshot, or null when absent or unreadable. */
  fun load(): LedgerSnapshot?

  /** Persists [snapshot]; [synchronous] waits for the write to reach disk. */
  fun save(snapshot: LedgerSnapshot, synchronous: Boolean = false)

  /** Removes the persisted snapshot without touching any other preference. */
  fun invalidate()
}

/**
 * An immutable in-memory `id -> fingerprint` snapshot of the Android AppSearch
 * index, persisted across process restarts.
 *
 * AppSearch cannot answer the set of indexed fingerprints in O(1): reading it
 * means paginating every full document. The ledger answers from a snapshot
 * instead and only rescans AppSearch when there is no usable persisted or
 * in-memory state — first launch, upgrade, expiry, limit overflow, corruption,
 * explicit invalidation, or after [releaseMemory].
 */
internal class FingerprintLedger(
  private val store: FingerprintLedgerStore,
  private val maxEntries: Int = DEFAULT_MAX_ENTRIES,
  private val ttlMs: Long = DEFAULT_TTL_MS,
  private val now: () -> Long = System::currentTimeMillis,
) {
  private var snapshot: Map<String, String>? = null
  private var updatedAtMs: Long = 0L

  /**
   * The current fingerprints, hydrating once from [loadFromBackend] when no
   * usable snapshot exists. The returned map is immutable.
   */
  fun readOrHydrate(loadFromBackend: () -> Map<String, String>): Map<String, String> {
    snapshot?.let { current ->
      if (isFresh(updatedAtMs)) return current
      invalidate()
    }

    val loaded = try {
      store.load()
    } catch (error: Throwable) {
      null
    }
    if (loaded != null && isUsable(loaded)) {
      val restored = immutableCopy(loaded.fingerprints)
      snapshot = restored
      updatedAtMs = loaded.updatedAtMs
      return restored
    }
    // Absent, corrupt, expired, or oversized persisted state cannot be trusted:
    // remove it so a failed rescan cannot leave a stale ledger behind.
    invalidate(removePersisted = true)

    val scanned = loadFromBackend()
    if (scanned.size > maxEntries) {
      // Never truncate: an oversized authoritative index is answered verbatim
      // and left unpersisted so the next call rescans it again.
      return immutableCopy(scanned)
    }
    val current = immutableCopy(scanned)
    val timestamp = now()
    snapshot = current
    updatedAtMs = timestamp
    store.save(LedgerSnapshot(current, timestamp))
    return current
  }

  /**
   * Applies the same delta the backend mutation applied: additions land first
   * and removals second, matching the backend's put-then-remove order.
   *
   * An unhydrated ledger stays unhydrated: persisting a delta on top of an
   * unknown index would record a partial view of the index before the first
   * authoritative hydration in [readOrHydrate].
   */
  fun commitUpdate(add: Map<String, String>, removeIds: List<String>) {
    val current = snapshot
    if (current == null) {
      // The backend has already changed, so any persisted snapshot from an
      // earlier process is now stale: drop it and stay unhydrated until the
      // next read rescans the authoritative index.
      store.invalidate()
      return
    }
    if (!isFresh(updatedAtMs)) {
      // An expired or clock-skewed snapshot is no authority for the delta:
      // drop it so the next read reconciles against the backend.
      invalidate()
      return
    }
    if (add.isEmpty() && removeIds.isEmpty()) return
    val updated = LinkedHashMap(current)
    for ((id, fingerprint) in add) {
      updated[id] = fingerprint
    }
    for (id in removeIds) {
      updated.remove(id)
    }
    if (updated == current) return
    if (updated.size > maxEntries) {
      invalidate()
      return
    }
    val next = immutableCopy(updated)
    // Keep the authoritative hydration timestamp: incremental updates must not
    // reset the TTL and postpone periodic reconciliation against the backend.
    snapshot = next
    store.save(LedgerSnapshot(next, updatedAtMs))
  }

  /** Resets the ledger to the authoritative empty index, saved synchronously. */
  fun commitClear() {
    val timestamp = now()
    val empty = emptyMap<String, String>()
    snapshot = empty
    updatedAtMs = timestamp
    store.save(LedgerSnapshot(empty, timestamp), synchronous = true)
  }

  /** Drops both the in-memory snapshot and the persisted keys. */
  fun invalidate() {
    invalidate(removePersisted = true)
  }

  private fun invalidate(removePersisted: Boolean) {
    snapshot = null
    updatedAtMs = 0L
    if (removePersisted) {
      store.invalidate()
    }
  }

  /** Drops only the in-memory snapshot, leaving persisted state intact. */
  fun releaseMemory() {
    snapshot = null
    updatedAtMs = 0L
  }

  private fun isUsable(loaded: LedgerSnapshot): Boolean =
    loaded.fingerprints.size <= maxEntries && isFresh(loaded.updatedAtMs)

  // age in 0..ttlMs rejects both an aged snapshot and one stamped in the future
  // by a backwards wall-clock correction.
  private fun isFresh(timestamp: Long): Boolean {
    val age = now() - timestamp
    return age in 0..ttlMs
  }

  private fun immutableCopy(entries: Map<String, String>): Map<String, String> =
    Collections.unmodifiableMap(LinkedHashMap(entries))

  companion object {
    const val DEFAULT_MAX_ENTRIES = 10_000
    const val DEFAULT_TTL_MS = 24 * 60 * 60 * 1000L
  }
}
