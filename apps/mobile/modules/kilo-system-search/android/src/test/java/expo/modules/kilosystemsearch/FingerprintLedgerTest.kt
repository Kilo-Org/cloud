package expo.modules.kilosystemsearch

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FingerprintLedgerTest {

  private class FakeStore : FingerprintLedgerStore {
    var snapshot: LedgerSnapshot? = null
    var saves = 0
    var synchronousSaves = 0
    var invalidations = 0
    var failLoad = false

    override fun load(): LedgerSnapshot? {
      if (failLoad) throw IllegalStateException("corrupt storage")
      return snapshot
    }

    override fun save(snapshot: LedgerSnapshot, synchronous: Boolean) {
      saves++
      if (synchronous) synchronousSaves++
      this.snapshot = snapshot
    }

    override fun invalidate() {
      invalidations++
      snapshot = null
    }
  }

  private class Clock(var now: Long = 1_000_000L) {
    fun read(): Long = now
  }

  @Test
  fun `hydrates once from the backend and answers later reads from memory`() {
    val store = FakeStore()
    val clock = Clock()
    val ledger = FingerprintLedger(store, maxEntries = 10_000, ttlMs = 1000L, now = clock::read)
    var scans = 0

    val first = ledger.readOrHydrate {
      scans++
      mapOf("a" to "fa", "b" to "fb")
    }
    val second = ledger.readOrHydrate {
      scans++
      mapOf("c" to "fc")
    }

    assertEquals(1, scans)
    assertEquals(mapOf("a" to "fa", "b" to "fb"), first)
    assertEquals(first, second)
    assertEquals(first, store.snapshot?.fingerprints)
  }

  @Test
  fun `reloads persisted state on a cold start without rescanning`() {
    val store = FakeStore()
    val clock = Clock()
    val firstProcess = FingerprintLedger(store, ttlMs = 1000L, now = clock::read)
    firstProcess.readOrHydrate { mapOf("a" to "fa") }

    val secondProcess = FingerprintLedger(store, ttlMs = 1000L, now = clock::read)
    var scans = 0
    val loaded = secondProcess.readOrHydrate {
      scans++
      emptyMap()
    }

    assertEquals(0, scans)
    assertEquals(mapOf("a" to "fa"), loaded)
  }

  @Test
  fun `incremental update applies additions before removals`() {
    val store = FakeStore()
    val clock = Clock()
    val ledger = FingerprintLedger(store, ttlMs = 1000L, now = clock::read)
    ledger.readOrHydrate { mapOf("a" to "fa", "b" to "fb") }

    ledger.commitUpdate(
      add = mapOf("b" to "fb-new", "c" to "fc", "shared" to "added"),
      removeIds = listOf("a", "shared"),
    )

    assertEquals(
      mapOf("b" to "fb-new", "c" to "fc"),
      store.snapshot?.fingerprints,
    )
    assertEquals(
      mapOf("b" to "fb-new", "c" to "fc"),
      ledger.readOrHydrate { error("must not rescan") },
    )
  }

  @Test
  fun `preserves arbitrary escaped fingerprint strings`() {
    val store = FakeStore()
    val ledger = FingerprintLedger(store, ttlMs = 1000L, now = Clock()::read)
    val escaped = "{\"quote\":\"value\",\"slash\":\"\\\\\",\"newline\":\"\\n\"}"
    ledger.readOrHydrate { mapOf("id\"with\\escape" to escaped) }

    assertEquals(mapOf("id\"with\\escape" to escaped), store.snapshot?.fingerprints)
  }

  @Test
  fun `skips persisting empty and no-op deltas`() {
    val store = FakeStore()
    val ledger = FingerprintLedger(store, ttlMs = 1000L, now = Clock()::read)
    ledger.readOrHydrate { mapOf("a" to "fa") }
    val savesAfterHydration = store.saves

    ledger.commitUpdate(emptyMap(), emptyList())
    ledger.commitUpdate(mapOf("a" to "fa"), emptyList())
    ledger.commitUpdate(emptyMap(), listOf("missing"))

    assertEquals(savesAfterHydration, store.saves)
  }

  @Test
  fun `leaves an unhydrated ledger unhydrated on update`() {
    val store = FakeStore()
    store.snapshot = LedgerSnapshot(mapOf("old" to "stale"), 1_000_000L)
    val ledger = FingerprintLedger(store, ttlMs = 1000L, now = Clock()::read)

    ledger.commitUpdate(mapOf("a" to "fa"), emptyList())

    assertNull(store.snapshot)
    assertEquals(0, store.saves)
    assertEquals(1, store.invalidations)

    var scans = 0
    val hydrated = ledger.readOrHydrate {
      scans++
      mapOf("a" to "fa", "b" to "fb")
    }
    assertEquals(1, scans)
    assertEquals(mapOf("a" to "fa", "b" to "fb"), hydrated)
  }

  @Test
  fun `clear resets to an authoritative empty ledger with a synchronous save`() {
    val store = FakeStore()
    val ledger = FingerprintLedger(store, ttlMs = 1000L, now = Clock()::read)
    ledger.readOrHydrate { mapOf("a" to "fa") }

    ledger.commitClear()

    assertEquals(emptyMap<String, String>(), store.snapshot?.fingerprints)
    assertEquals(1, store.synchronousSaves)
    assertEquals(emptyMap<String, String>(), ledger.readOrHydrate { error("must not rescan") })
  }

  @Test
  fun `invalidation clears both memory and persisted state`() {
    val store = FakeStore()
    val ledger = FingerprintLedger(store, ttlMs = 1000L, now = Clock()::read)
    ledger.readOrHydrate { mapOf("a" to "fa") }

    ledger.invalidate()

    assertNull(store.snapshot)
    assertEquals(1, store.invalidations)
    var rescanned = false
    ledger.readOrHydrate {
      rescanned = true
      mapOf("b" to "fb")
    }
    assertTrue(rescanned)
  }

  @Test
  fun `releaseMemory keeps persisted state and reloads without a rescan`() {
    val store = FakeStore()
    val ledger = FingerprintLedger(store, ttlMs = 1000L, now = Clock()::read)
    ledger.readOrHydrate { mapOf("a" to "fa") }

    ledger.releaseMemory()

    assertEquals(mapOf("a" to "fa"), store.snapshot?.fingerprints)
    var scanned = false
    val loaded = ledger.readOrHydrate {
      scanned = true
      emptyMap()
    }
    assertFalse(scanned)
    assertEquals(mapOf("a" to "fa"), loaded)
  }

  @Test
  fun `expired and future-stamped snapshots are invalidated and rescanned`() {
    val store = FakeStore()
    val clock = Clock()
    val ledger = FingerprintLedger(store, ttlMs = 1000L, now = clock::read)
    ledger.readOrHydrate { mapOf("a" to "fa") }

    clock.now += 1001L
    var scans = 0
    val refreshed = ledger.readOrHydrate {
      scans++
      mapOf("b" to "fb")
    }
    assertEquals(1, scans)
    assertEquals(mapOf("b" to "fb"), refreshed)

    // A wall-clock correction moving backwards stamps the snapshot in the future.
    clock.now -= 5000L
    val afterSkew = ledger.readOrHydrate {
      scans++
      mapOf("c" to "fc")
    }
    assertEquals(2, scans)
    assertEquals(mapOf("c" to "fc"), afterSkew)
  }

  @Test
  fun `oversized snapshots are not persisted and fall back to the backend`() {
    val store = FakeStore()
    val ledger = FingerprintLedger(store, maxEntries = 2, ttlMs = 1000L, now = Clock()::read)
    var scans = 0
    val oversized = mapOf("a" to "fa", "b" to "fb", "c" to "fc")

    val returned = ledger.readOrHydrate {
      scans++
      oversized
    }

    assertEquals(oversized, returned)
    assertNull(store.snapshot)
    ledger.readOrHydrate {
      scans++
      oversized
    }
    assertEquals(2, scans)
  }

  @Test
  fun `an expired snapshot is invalidated instead of resurrected by an update`() {
    val store = FakeStore()
    val clock = Clock()
    val ledger = FingerprintLedger(store, ttlMs = 1000L, now = clock::read)
    ledger.readOrHydrate { mapOf("a" to "fa") }

    clock.now += 1001L
    ledger.commitUpdate(mapOf("b" to "fb"), emptyList())

    assertNull(store.snapshot)
    assertEquals(1, store.invalidations)
    var scans = 0
    val rescanned = ledger.readOrHydrate {
      scans++
      mapOf("b" to "fb")
    }
    assertEquals(1, scans)
    assertEquals(mapOf("b" to "fb"), rescanned)
  }

  @Test
  fun `incremental updates preserve the hydration timestamp so the TTL still expires`() {
    val store = FakeStore()
    val clock = Clock()
    val ledger = FingerprintLedger(store, ttlMs = 1000L, now = clock::read)
    ledger.readOrHydrate { mapOf("a" to "fa") }
    val hydratedAt = store.snapshot?.updatedAtMs

    clock.now += 500L
    ledger.commitUpdate(mapOf("b" to "fb"), emptyList())

    assertEquals(hydratedAt, store.snapshot?.updatedAtMs)

    clock.now += 501L
    var scans = 0
    val reconciled = ledger.readOrHydrate {
      scans++
      mapOf("c" to "fc")
    }
    assertEquals(1, scans)
    assertEquals(mapOf("c" to "fc"), reconciled)
  }

  @Test
  fun `overflow on an update invalidates and next read rescans`() {
    val store = FakeStore()
    val ledger = FingerprintLedger(store, maxEntries = 2, ttlMs = 1000L, now = Clock()::read)
    ledger.readOrHydrate { mapOf("a" to "fa") }

    ledger.commitUpdate(mapOf("b" to "fb", "c" to "fc"), emptyList())

    assertNull(store.snapshot)
    var rescanned = false
    ledger.readOrHydrate {
      rescanned = true
      mapOf("a" to "fa", "b" to "fb")
    }
    assertTrue(rescanned)
  }

  @Test
  fun `corrupt storage is rejected and replaced by a backend scan`() {
    val store = FakeStore()
    store.failLoad = true
    val ledger = FingerprintLedger(store, ttlMs = 1000L, now = Clock()::read)

    var scans = 0
    val hydrated = ledger.readOrHydrate {
      scans++
      mapOf("a" to "fa")
    }

    assertEquals(1, scans)
    assertEquals(mapOf("a" to "fa"), hydrated)
    assertEquals(1, store.invalidations)
    assertEquals(mapOf("a" to "fa"), store.snapshot?.fingerprints)
  }
}
