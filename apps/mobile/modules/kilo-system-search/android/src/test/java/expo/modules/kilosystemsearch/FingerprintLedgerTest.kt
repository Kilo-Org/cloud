package expo.modules.kilosystemsearch

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class FingerprintLedgerTest {

  @Test
  fun `serializes and parses entries deterministically`() {
    val ledger = FingerprintLedger.of(mapOf("b" to "fp-2", "a" to "fp-1"))

    val serialized = ledger.serialize()
    assertEquals("a=fp-1\nb=fp-2", serialized)

    val parsed = FingerprintLedger.parse(serialized)
    assertNotNull(parsed)
    assertEquals(mapOf("a" to "fp-1", "b" to "fp-2"), parsed!!.snapshot())
  }

  @Test
  fun `round trips values containing separators and reserved characters`() {
    val entries = mapOf(
      "id with space" to "fp=with=equals",
      "line\nbreak" to "fp%with%percent",
      "unicode-\u00e9" to "",
    )
    val parsed = FingerprintLedger.parse(FingerprintLedger.of(entries).serialize())
    assertNotNull(parsed)
    assertEquals(entries, parsed!!.snapshot())
  }

  @Test
  fun `parses an empty serialized ledger as empty initialized state`() {
    val parsed = FingerprintLedger.parse("")
    assertNotNull(parsed)
    assertEquals(emptyMap<String, String>(), parsed!!.snapshot())
  }

  @Test
  fun `rejects corrupted serialized data`() {
    assertNull(FingerprintLedger.parse("missing-separator"))
    assertNull(FingerprintLedger.parse("=value"))
    assertNull(FingerprintLedger.parse("id=bad%2"))
    assertNull(FingerprintLedger.parse("a=1\na=2"))
  }

  @Test
  fun `updates and removals apply to the ledger snapshot`() {
    val ledger = FingerprintLedger.empty()
    ledger.put("a", "fp-a")
    ledger.put("b", "fp-b")
    ledger.remove("a")
    assertEquals(mapOf("b" to "fp-b"), ledger.snapshot())

    ledger.put("b", "fp-b2")
    assertEquals(mapOf("b" to "fp-b2"), ledger.snapshot())
  }

  @Test
  fun `cache bounds entries, expires after ttl, and supports invalidation`() {
    var now = 1_000L
    val cache = FingerprintLedgerCache(maxEntries = 2, ttlMs = 100L, now = { now })

    cache.put(mapOf("a" to "1"))
    assertEquals(mapOf("a" to "1"), cache.get())

    now += 101L
    assertNull(cache.get())

    // Oversized ledgers are not held in memory.
    cache.put(mapOf("a" to "1", "b" to "2", "c" to "3"))
    assertNull(cache.get())

    // An oversized write also clears any previously cached smaller ledger.
    now = 2_000L
    cache.put(mapOf("a" to "1"))
    assertNotNull(cache.get())
    cache.put(mapOf("a" to "1", "b" to "2", "c" to "3"))
    assertNull(cache.get())

    cache.put(mapOf("a" to "1", "b" to "2"))
    assertNotNull(cache.get())
    cache.invalidate()
    assertNull(cache.get())
  }
}
