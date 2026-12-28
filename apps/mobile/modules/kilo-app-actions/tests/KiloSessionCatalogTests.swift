import Foundation

@main struct KiloSessionCatalogTests {
  static func main() {
    let suiteName = "kilo-session-catalog-tests-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }

    let sample = [KiloSessionCatalogEntry(id: "sess-1", title: "Private session")]
    KiloSessionCatalogStore.replace(sample, defaults: defaults)
    KiloSessionCatalogStore.setLock(enabled: true, interval: 300, defaults: defaults)
    KiloSessionCatalogStore.setVisible(true, defaults: defaults)

    let t0 = Date(timeIntervalSince1970: 1_700_000_000)
    precondition(
      KiloSessionCatalogStore.entries(defaults: defaults, now: t0) == sample,
      "unlocked foreground app exposes catalog entries"
    )
    precondition(
      !KiloSessionCatalogStore.isLocked(defaults: defaults, now: t0),
      "unlocked foreground app reports not locked"
    )

    // App enters background at t0.
    KiloSessionCatalogStore.recordBackgroundedAt(defaults: defaults, now: t0)

    // Background lock expires after 300s; app returns to foreground at t0 + 301s
    // BEFORE JavaScript calls setVisible(false).
    let afterExpiry = t0.addingTimeInterval(301)
    precondition(
      KiloSessionCatalogStore.isLocked(defaults: defaults, now: afterExpiry),
      "expired background lock reports locked before foreground reconciliation"
    )
    KiloSessionCatalogStore.handleDidBecomeActive(defaults: defaults, now: afterExpiry)

    precondition(
      KiloSessionCatalogStore.entries(defaults: defaults, now: afterExpiry).isEmpty,
      "expired background lock must keep catalog withheld on foreground return before JS runs"
    )
    precondition(
      KiloSessionCatalogStore.isLocked(defaults: defaults, now: afterExpiry),
      "expired background lock remains reported locked after foreground reconciliation"
    )
    let byId = KiloSessionCatalogStore.entries(
      forIdentifiers: ["sess-1"],
      defaults: defaults,
      now: afterExpiry
    )
    precondition(
      byId == [KiloSessionCatalogEntry(id: "sess-1", title: "")],
      "identifier lookup must withhold title while locked on foreground return"
    )

    // Even later, before unlock completes, entries stay withheld.
    precondition(
      KiloSessionCatalogStore.entries(defaults: defaults, now: t0.addingTimeInterval(305)).isEmpty,
      "catalog remains withheld until setVisible(true)"
    )

    // Once the user unlocks and JS calls setVisible(true), titles reopen.
    KiloSessionCatalogStore.setVisible(true, defaults: defaults)
    precondition(
      KiloSessionCatalogStore.entries(defaults: defaults, now: t0.addingTimeInterval(306)) == sample,
      "unlocking via setVisible(true) restores catalog visibility"
    )
    precondition(
      !KiloSessionCatalogStore.isLocked(defaults: defaults, now: t0.addingTimeInterval(306)),
      "unlocking via setVisible(true) reports not locked"
    )

    // Returning within the grace interval clears backgroundedAt so staying in
    // foreground past t0 + interval does not falsely lock out titles.
    let t1 = Date(timeIntervalSince1970: 1_700_001_000)
    KiloSessionCatalogStore.recordBackgroundedAt(defaults: defaults, now: t1)
    KiloSessionCatalogStore.handleDidBecomeActive(
      defaults: defaults,
      now: t1.addingTimeInterval(10)
    )
    precondition(
      KiloSessionCatalogStore.entries(defaults: defaults, now: t1.addingTimeInterval(400)) == sample,
      "short background return inside grace window keeps unlocked foreground catalog readable"
    )

    // Clock rollback while backgrounded fails closed.
    let t2 = Date(timeIntervalSince1970: 1_700_002_000)
    KiloSessionCatalogStore.recordBackgroundedAt(defaults: defaults, now: t2)
    KiloSessionCatalogStore.handleDidBecomeActive(
      defaults: defaults,
      now: t2.addingTimeInterval(-5)
    )
    precondition(
      KiloSessionCatalogStore.entries(defaults: defaults, now: t2.addingTimeInterval(-5)).isEmpty,
      "clock rollback across background return must fail closed"
    )
    precondition(
      KiloSessionCatalogStore.isLocked(defaults: defaults, now: t2.addingTimeInterval(-5)),
      "clock rollback across background return reports locked"
    )

    // A cold launch with App Lock enabled starts closed before any unlock.
    let freshSuiteName = "kilo-session-catalog-lock-tests-\(UUID().uuidString)"
    let freshDefaults = UserDefaults(suiteName: freshSuiteName)!
    defer { freshDefaults.removePersistentDomain(forName: freshSuiteName) }
    precondition(
      !KiloSessionCatalogStore.isLocked(defaults: freshDefaults, now: t0),
      "app lock disabled reports not locked"
    )
    KiloSessionCatalogStore.setVisible(false, defaults: defaults)
    KiloSessionCatalogStore.setLock(enabled: true, interval: 300, defaults: freshDefaults)
    precondition(
      KiloSessionCatalogStore.isLocked(defaults: freshDefaults, now: t0),
      "cold launch with app lock enabled reports locked before unlock"
    )

    print("KiloSessionCatalog: all checks passed")
  }
}
