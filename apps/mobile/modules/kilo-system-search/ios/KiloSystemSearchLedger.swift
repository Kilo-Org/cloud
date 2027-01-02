import Foundation

/// Persistence seam for the indexed-fingerprint ledger, kept Foundation-only so
/// host Swift checks can count backing-store reads without touching the app's
/// real defaults domain.
protocol KiloSystemSearchLedgerStorage: AnyObject {
  func read() -> Any?
  func write(_ ledger: [String: String])
  func remove()
}

/// The production ledger store: the `UserDefaults` dictionary under the shared
/// ledger key.
final class KiloSystemSearchUserDefaultsStorage: KiloSystemSearchLedgerStorage {
  private let defaults: UserDefaults
  private let key: String

  init(
    defaults: UserDefaults = .standard,
    key: String = KiloSystemSearchLedger.ledgerKey
  ) {
    self.defaults = defaults
    self.key = key
  }

  func read() -> Any? {
    defaults.dictionary(forKey: key)
  }

  func write(_ ledger: [String: String]) {
    defaults.set(ledger, forKey: key)
  }

  func remove() {
    defaults.removeObject(forKey: key)
  }
}

/// Process-wide owner of the `id -> fingerprint` ledger.
///
/// `UserDefaults` is the durable source of truth, but bridging its dictionary
/// on every read and every commit costs work proportional to the whole ledger.
/// This owner keeps one bounded, expiring snapshot of the complete ledger in
/// memory and serializes cache access together with every backing-store
/// read-modify-write and removal, so the module's serial operation queue and
/// concurrent `indexedFingerprints` reads observe one consistent ledger.
final class KiloSystemSearchLedger {
  static let ledgerKey = "kilo-system-search-indexed-fingerprints"

  /// Snapshots larger than this are returned and persisted in full but never
  /// cached, so memory retained by the cache stays bounded.
  static let maxCachedEntries = 10_000

  /// A cached snapshot is reused for strictly less than this many seconds on
  /// the injected monotonic clock.
  static let cacheTTL: TimeInterval = 60

  static let shared = KiloSystemSearchLedger(
    storage: KiloSystemSearchUserDefaultsStorage(),
    clock: { ProcessInfo.processInfo.systemUptime }
  )

  private struct Snapshot {
    let entries: [String: String]
    let cachedAt: TimeInterval
  }

  private let storage: KiloSystemSearchLedgerStorage
  private let clock: () -> TimeInterval
  private let lock = NSLock()
  private var cached: Snapshot?

  init(
    storage: KiloSystemSearchLedgerStorage,
    clock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
  ) {
    self.storage = storage
    self.clock = clock
  }

  /// The complete current ledger. A valid cached snapshot answers without
  /// touching the backing store; otherwise the persisted dictionary is loaded
  /// and cached when it fits within the retention bound.
  func snapshot() -> [String: String] {
    lock.lock()
    defer { lock.unlock() }
    return currentLocked()
  }

  /// Applies additions and then removals to the persisted ledger in one locked
  /// read-modify-write. An identifier present in both lists is removed, matching
  /// CoreSpotlight and Android where removals are applied after additions.
  func commit(additions: [String: String], removeIds: [String]) {
    lock.lock()
    defer { lock.unlock() }
    var ledger = currentLocked()
    for (id, fingerprint) in additions {
      ledger[id] = fingerprint
    }
    for id in removeIds {
      ledger[id] = nil
    }
    storage.write(ledger)
    cacheLocked(ledger)
  }

  /// Removes the persisted ledger and invalidates the cached snapshot under the
  /// same lock, so a concurrent read cannot observe one without the other.
  func clear() {
    lock.lock()
    defer { lock.unlock() }
    storage.remove()
    cached = nil
  }

  private func currentLocked() -> [String: String] {
    let now = clock()
    if let cached, isValid(cached, at: now) {
      return cached.entries
    }
    let ledger = loadLocked()
    cacheLocked(ledger, at: now)
    return ledger
  }

  private func isValid(_ snapshot: Snapshot, at now: TimeInterval) -> Bool {
    let age = now - snapshot.cachedAt
    return age >= 0 && age < Self.cacheTTL
  }

  private func loadLocked() -> [String: String] {
    guard let persisted = storage.read() as? [String: String] else {
      return [:]
    }
    return persisted
  }

  private func cacheLocked(_ ledger: [String: String], at now: TimeInterval? = nil) {
    guard ledger.count <= Self.maxCachedEntries else {
      // An oversized snapshot replaces any smaller cached one but is never
      // retained itself.
      cached = nil
      return
    }
    cached = Snapshot(entries: ledger, cachedAt: now ?? clock())
  }
}
