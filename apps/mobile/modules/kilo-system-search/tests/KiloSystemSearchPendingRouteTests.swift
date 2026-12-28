import Foundation

@main struct KiloSystemSearchPendingRouteTests {
  static func main() {
    let suiteName = "kilo-system-search-pending-route-tests-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }

    let t0 = Date(timeIntervalSince1970: 1_700_000_000)

    // Fresh route within 5 minutes is returned once and cleared.
    KiloSystemSearchPendingRoute.store("session:abc", defaults: defaults, now: t0)
    let withinWindow = t0.addingTimeInterval(KiloSystemSearchPendingRoute.maxAge)
    precondition(
      KiloSystemSearchPendingRoute.consume(defaults: defaults, now: withinWindow) == "session:abc",
      "route within 5-minute window must be consumed"
    )
    precondition(
      KiloSystemSearchPendingRoute.consume(defaults: defaults, now: withinWindow) == nil,
      "route must be single-shot"
    )

    // Expired route past 5 minutes is dropped and both keys are removed.
    KiloSystemSearchPendingRoute.store("session:stale", defaults: defaults, now: t0)
    let expired = t0.addingTimeInterval(KiloSystemSearchPendingRoute.maxAge + 1)
    precondition(
      KiloSystemSearchPendingRoute.consume(defaults: defaults, now: expired) == nil,
      "route past 5-minute expiry must return nil"
    )
    precondition(defaults.object(forKey: KiloSystemSearchPendingRoute.pendingRouteKey) == nil)
    precondition(defaults.object(forKey: KiloSystemSearchPendingRoute.pendingRouteWrittenAtKey) == nil)

    // Future-dated timestamp (clock rolled back) fails closed.
    KiloSystemSearchPendingRoute.store("session:future", defaults: defaults, now: t0)
    precondition(
      KiloSystemSearchPendingRoute.consume(defaults: defaults, now: t0.addingTimeInterval(-10)) == nil,
      "negative age must fail closed"
    )

    // Legacy slot without a timestamp fails closed and cleans up.
    defaults.set("session:legacy", forKey: KiloSystemSearchPendingRoute.pendingRouteKey)
    precondition(
      KiloSystemSearchPendingRoute.consume(defaults: defaults, now: t0) == nil,
      "slot without timestamp must not be returned"
    )
    precondition(defaults.object(forKey: KiloSystemSearchPendingRoute.pendingRouteKey) == nil)

    // Sign-out clear deletes both keys so a subsequent account never consumes a stale tap.
    KiloSystemSearchPendingRoute.store("session:prior-account", defaults: defaults, now: t0)
    KiloSystemSearchPendingRoute.clear(defaults: defaults)
    precondition(defaults.object(forKey: KiloSystemSearchPendingRoute.pendingRouteKey) == nil)
    precondition(defaults.object(forKey: KiloSystemSearchPendingRoute.pendingRouteWrittenAtKey) == nil)
    precondition(
      KiloSystemSearchPendingRoute.consume(defaults: defaults, now: t0) == nil,
      "cleared route must not survive sign-out"
    )

    print("KiloSystemSearchPendingRoute: all checks passed")
  }
}
