import Foundation

/// Single-shot pending Spotlight route slot with expiry and sign-out cleanup.
///
/// Kept Foundation-only so host Swift checks can exercise expiry and clear
/// semantics directly without CoreSpotlight or ExpoModulesCore.
enum KiloSystemSearchPendingRoute {
  static let pendingRouteKey = "kilo-system-search-pending-route"
  static let pendingRouteWrittenAtKey = "kilo-system-search-pending-route-written-at"

  /// Matches Android's `PENDING_ROUTE_MAX_AGE_MS = 5 * 60 * 1000L`.
  static let maxAge: TimeInterval = 5 * 60

  /// Guards the single-shot slot against concurrent subscriber writes and module reads/clears.
  static let lock = NSLock()

  static func store(
    _ identifier: String,
    defaults: UserDefaults = .standard,
    now: Date = Date()
  ) {
    lock.lock()
    defer { lock.unlock() }
    defaults.set(identifier, forKey: pendingRouteKey)
    defaults.set(now.timeIntervalSince1970, forKey: pendingRouteWrittenAtKey)
  }

  static func consume(
    defaults: UserDefaults = .standard,
    now: Date = Date()
  ) -> String? {
    lock.lock()
    defer { lock.unlock() }
    let identifier = defaults.string(forKey: pendingRouteKey)
    let writtenAt = defaults.object(forKey: pendingRouteWrittenAtKey) as? Double
    defaults.removeObject(forKey: pendingRouteKey)
    defaults.removeObject(forKey: pendingRouteWrittenAtKey)
    guard let identifier, !identifier.isEmpty, let writtenAt else {
      return nil
    }
    let age = now.timeIntervalSince1970 - writtenAt
    guard age >= 0 && age <= maxAge else {
      return nil
    }
    return identifier
  }

  static func clear(defaults: UserDefaults = .standard) {
    lock.lock()
    defer { lock.unlock() }
    defaults.removeObject(forKey: pendingRouteKey)
    defaults.removeObject(forKey: pendingRouteWrittenAtKey)
  }
}
