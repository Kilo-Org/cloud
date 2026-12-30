import Dispatch
import Foundation

final class CountingLedgerStorage: KiloSystemSearchLedgerStorage {
  private(set) var readCount = 0
  private(set) var writeCount = 0
  private(set) var removeCount = 0
  var raw: Any?

  init(raw: Any? = nil) {
    self.raw = raw
  }

  func resetCounts() {
    readCount = 0
    writeCount = 0
    removeCount = 0
  }

  func read() -> Any? {
    readCount += 1
    return raw
  }

  func write(_ ledger: [String: String]) {
    writeCount += 1
    raw = ledger
  }

  func remove() {
    removeCount += 1
    raw = nil
  }
}

@main struct KiloSystemSearchLedgerTests {
  static func main() {
    testCacheHitAndExpiry()
    testMalformedValueFallsBackToEmpty()
    testCommitUpdatesAndOverlapPrecedence()
    testSizeBoundaryAndOversizedFallback()
    testClearRemovesAndInvalidates()
    testPersistenceAcrossOwnerRecreation()
    testUserDefaultsStorage()
    testConcurrentReadsCommitsAndClears()
    print("KiloSystemSearchLedger: all checks passed")
  }

  private static func testCacheHitAndExpiry() {
    var now: TimeInterval = 100
    let storage = CountingLedgerStorage(raw: ["a": "1"])
    let ledger = KiloSystemSearchLedger(storage: storage, clock: { now })

    // Cold load bridges the persisted ledger once.
    precondition(ledger.snapshot() == ["a": "1"], "cold read returns persisted ledger")
    precondition(storage.readCount == 1, "cold read loads backing store once")
    precondition(storage.writeCount == 0, "read must not write")

    // Cache hit does no backing-store work and returns an equal snapshot.
    precondition(ledger.snapshot() == ["a": "1"], "cached read returns ledger")
    precondition(ledger.snapshot() == ["a": "1"], "repeated cached read returns ledger")
    precondition(storage.readCount == 1, "cache hit must not reload backing store")

    // Still fresh one tick before expiry.
    now += KiloSystemSearchLedger.cacheTTL - 1
    _ = ledger.snapshot()
    precondition(storage.readCount == 1, "snapshot before TTL expiry stays cached")

    // Expires at exactly the TTL boundary and reloads.
    now += 1
    let reloaded = ledger.snapshot()
    precondition(reloaded == ["a": "1"], "expired reload returns ledger")
    precondition(storage.readCount == 2, "snapshot at TTL expiry reloads backing store")

    // Fresh again after the reload.
    _ = ledger.snapshot()
    precondition(storage.readCount == 2, "reloaded snapshot is cached again")
  }

  private static func testMalformedValueFallsBackToEmpty() {
    // Non-string values, and non-dictionary values, retain the existing empty
    // fallback instead of failing or leaking partial entries.
    let mixed = CountingLedgerStorage(raw: ["a": "1", "b": 2] as [String: Any])
    let malformedLedger = KiloSystemSearchLedger(storage: mixed, clock: { 0 })
    precondition(malformedLedger.snapshot().isEmpty, "mixed-type ledger falls back to empty")
    precondition(mixed.readCount == 1, "malformed read loads once")

    let scalar = CountingLedgerStorage(raw: "not-a-dictionary")
    let scalarLedger = KiloSystemSearchLedger(storage: scalar, clock: { 0 })
    precondition(scalarLedger.snapshot().isEmpty, "scalar value falls back to empty")
  }

  private static func testCommitUpdatesAndOverlapPrecedence() {
    let storage = CountingLedgerStorage(raw: ["a": "1", "b": "2"])
    let ledger = KiloSystemSearchLedger(storage: storage, clock: { 0 })
    precondition(ledger.snapshot() == ["a": "1", "b": "2"])
    storage.resetCounts()

    // Identifier in both lists keeps the added fingerprint (remove then add).
    ledger.commit(additions: ["b": "22", "c": "3"], removeIds: ["a", "b"])
    let expected = ["b": "22", "c": "3"]
    precondition(storage.writeCount == 1, "commit writes once")
    precondition(storage.readCount == 0, "commit reuses the valid cached snapshot")
    precondition(storage.raw as? [String: String] == expected, "commit persists updated ledger")
    precondition(ledger.snapshot() == expected, "cached snapshot reflects commit")
    precondition(storage.readCount == 0, "read after commit stays cached")
  }

  private static func testSizeBoundaryAndOversizedFallback() {
    var boundary: [String: String] = [:]
    for index in 0..<KiloSystemSearchLedger.maxCachedEntries {
      boundary["k\(index)"] = "v\(index)"
    }

    let boundaryStorage = CountingLedgerStorage(raw: boundary)
    let boundaryLedger = KiloSystemSearchLedger(storage: boundaryStorage, clock: { 0 })
    precondition(
      boundaryLedger.snapshot().count == KiloSystemSearchLedger.maxCachedEntries,
      "boundary-sized snapshot returns every entry"
    )
    precondition(boundaryStorage.readCount == 1)
    precondition(
      boundaryLedger.snapshot().count == KiloSystemSearchLedger.maxCachedEntries,
      "boundary-sized snapshot is returned again"
    )
    precondition(boundaryStorage.readCount == 1, "boundary-sized snapshot is cached")

    var oversized = boundary
    oversized["k-extra"] = "v-extra"
    let oversizedStorage = CountingLedgerStorage(raw: oversized)
    let oversizedLedger = KiloSystemSearchLedger(storage: oversizedStorage, clock: { 0 })
    precondition(
      oversizedLedger.snapshot().count == KiloSystemSearchLedger.maxCachedEntries + 1,
      "oversized snapshot returns every entry"
    )
    precondition(oversizedStorage.readCount == 1)
    precondition(
      oversizedLedger.snapshot().count == KiloSystemSearchLedger.maxCachedEntries + 1,
      "oversized snapshot still returns every entry"
    )
    precondition(oversizedStorage.readCount == 2, "oversized snapshot is never cached")

    // An oversized snapshot replacing a cached one invalidates that cache.
    var replacingNow: TimeInterval = 0
    let replacingStorage = CountingLedgerStorage(raw: boundary)
    let replacingLedger = KiloSystemSearchLedger(storage: replacingStorage, clock: { replacingNow })
    precondition(
      replacingLedger.snapshot().count == KiloSystemSearchLedger.maxCachedEntries
    )
    precondition(replacingStorage.readCount == 1)
    replacingStorage.raw = oversized
    replacingNow += KiloSystemSearchLedger.cacheTTL
    precondition(
      replacingLedger.snapshot().count == KiloSystemSearchLedger.maxCachedEntries + 1,
      "oversized reload returns full ledger"
    )
    precondition(replacingStorage.readCount == 2)
    _ = replacingLedger.snapshot()
    precondition(
      replacingStorage.readCount == 3,
      "oversized reload invalidates the previous cached snapshot"
    )

    // A commit producing an oversized ledger persists it in full and does not
    // leave a stale cached snapshot behind.
    let growthStorage = CountingLedgerStorage(raw: ["seed": "1"])
    let growthLedger = KiloSystemSearchLedger(storage: growthStorage, clock: { 0 })
    _ = growthLedger.snapshot()
    var additions: [String: String] = [:]
    for index in 0..<KiloSystemSearchLedger.maxCachedEntries {
      additions["g\(index)"] = "v\(index)"
    }
    growthLedger.commit(additions: additions, removeIds: [])
    precondition(
      (growthStorage.raw as? [String: String])?.count ==
        KiloSystemSearchLedger.maxCachedEntries + 1,
      "oversized commit persists every entry"
    )
    precondition(
      growthLedger.snapshot().count == KiloSystemSearchLedger.maxCachedEntries + 1,
      "oversized commit is returned in full"
    )
    precondition(growthStorage.readCount == 2, "oversized commit invalidates cache")
  }

  private static func testClearRemovesAndInvalidates() {
    let storage = CountingLedgerStorage(raw: ["a": "1"])
    let ledger = KiloSystemSearchLedger(storage: storage, clock: { 0 })
    precondition(ledger.snapshot() == ["a": "1"])
    precondition(storage.readCount == 1)
    storage.resetCounts()

    ledger.clear()
    precondition(storage.removeCount == 1, "clear removes persisted ledger")
    precondition(storage.raw == nil, "clear leaves no persisted ledger")
    precondition(ledger.snapshot().isEmpty, "read after clear is empty")
    precondition(storage.readCount == 1, "read after clear reloads invalidated cache")
  }

  private static func testPersistenceAcrossOwnerRecreation() {
    let storage = CountingLedgerStorage(raw: ["a": "1"])
    let first = KiloSystemSearchLedger(storage: storage, clock: { 0 })
    first.commit(additions: ["b": "2"], removeIds: ["a"])
    precondition(first.snapshot() == ["b": "2"])

    let second = KiloSystemSearchLedger(storage: storage, clock: { 0 })
    precondition(second.snapshot() == ["b": "2"], "new owner loads persisted ledger")
    precondition(storage.readCount >= 1)
  }

  private static func testUserDefaultsStorage() {
    let suiteName = "kilo-system-search-ledger-tests-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }

    let storage = KiloSystemSearchUserDefaultsStorage(defaults: defaults)
    let ledger = KiloSystemSearchLedger(storage: storage, clock: { 0 })
    ledger.commit(additions: ["session": "fingerprint"], removeIds: [])
    precondition(
      defaults.dictionary(forKey: KiloSystemSearchLedger.ledgerKey) as? [String: String] ==
        ["session": "fingerprint"],
      "ledger persists under the shared defaults key"
    )

    let recreated = KiloSystemSearchLedger(storage: storage, clock: { 0 })
    precondition(recreated.snapshot() == ["session": "fingerprint"])

    recreated.clear()
    precondition(defaults.object(forKey: KiloSystemSearchLedger.ledgerKey) == nil)
    precondition(recreated.snapshot().isEmpty)

    defaults.set("corrupt", forKey: KiloSystemSearchLedger.ledgerKey)
    let corrupt = KiloSystemSearchLedger(storage: storage, clock: { 0 })
    precondition(corrupt.snapshot().isEmpty, "corrupt persisted value falls back to empty")
  }

  private static func testConcurrentReadsCommitsAndClears() {
    let storage = CountingLedgerStorage(raw: ["seed": "0"])
    let ledger = KiloSystemSearchLedger(storage: storage, clock: { 0 })
    let group = DispatchGroup()
    let queue = DispatchQueue.global()

    for _ in 0..<24 {
      group.enter()
      queue.async {
        for _ in 0..<50 {
          _ = ledger.snapshot()
        }
        group.leave()
      }
    }
    for writer in 0..<8 {
      group.enter()
      queue.async {
        for step in 0..<10 {
          ledger.commit(
            additions: ["w\(writer)-\(step)": "v\(step)"],
            removeIds: []
          )
        }
        group.leave()
      }
    }
    group.wait()

    // Every read and commit serialized through the same valid cache snapshot.
    precondition(storage.readCount == 1, "concurrent reads and commits reuse one cold load")
    precondition(storage.writeCount == 80, "each commit writes the ledger once")
    let committed = ledger.snapshot()
    precondition(committed.count == 81, "all concurrent commits are present")
    precondition(committed == storage.raw as? [String: String], "cache matches persisted ledger")

    // Concurrent clears and reads leave an empty persisted and cached ledger.
    let clearGroup = DispatchGroup()
    for _ in 0..<8 {
      clearGroup.enter()
      queue.async {
        ledger.clear()
        clearGroup.leave()
      }
    }
    for _ in 0..<16 {
      clearGroup.enter()
      queue.async {
        _ = ledger.snapshot()
        clearGroup.leave()
      }
    }
    clearGroup.wait()

    precondition(storage.raw == nil, "clears remove persisted ledger")
    precondition(ledger.snapshot().isEmpty, "ledger is empty after clears")
  }
}
