import ExpoModulesCore
import FileProvider
#if canImport(UIKit)
import UIKit
#endif

/**
 JS bridge that owns the iOS File Provider domain serving the artifact mirror.

 A `com.apple.fileprovider-nonui` extension has no domain until its containing
 app adds one, so this lives in the app process: `ArtifactMirrorSyncMount`
 calls `registerArtifactsProviderDomain()` on a signed-in mount and the mirror
 engine calls `notifyArtifactsChanged()` after each sync. The extension itself
 (`apps/mobile/targets/ArtifactsFileProvider/`) only reads the app-group mirror.
 */
public final class ArtifactsProviderModule: Module {
  /**
   The one domain this app owns. iOS keys the extension behind it, so the
   identifier must never change once shipped.
   */
  private static let domainIdentifier = "com.kilocode.kiloapp.artifacts"

  /** The location's name in the Files app. */
  private static let domainDisplayName = "Kilo"

  /** App group shared with the extension; must match its entitlement. */
  private static let appGroupIdentifier = "group.com.kilocode.kiloapp"

  /**
   The Biometric App Lock terms this process mirrors into the shared app
   group. `ArtifactsFileProviderExtension` reads the same keys from the same
   suite, so a rename has to move both together.
   */
  private static let lockEnabledKey = "artifacts-provider-lock-enabled"
  private static let lockIntervalKey = "artifacts-provider-lock-interval"
  private static let lockBackgroundedAtKey = "artifacts-provider-backgrounded-at"
  private static let lockVisibleKey = "artifacts-provider-lock-visible"

  private var observers: [NSObjectProtocol] = []

  private static var sharedDefaults: UserDefaults? {
    UserDefaults(suiteName: appGroupIdentifier)
  }

  public func definition() -> ModuleDefinition {
    Name("ArtifactsProvider")

    // Named for the JS bridge (`src/lib/artifacts/artifact-provider-native.ts`).
    Function("registerArtifactsProviderDomain") {
      self.registerProviderDomain()
    }

    // Android's provider is served in-process and carries no domain, so only
    // the iOS entry point does anything here.
    Function("notifyArtifactsChanged") {
      self.notifyArtifactsChanged()
    }

    Function("setArtifactsLock") { (enabled: Bool, intervalMs: Double) in
      self.setLock(enabled: enabled, intervalMs: intervalMs)
    }

    Function("setArtifactsVisible") { (visible: Bool) in
      self.setVisible(visible)
    }

    OnCreate {
      self.installLifecycleObservers()
      // A fresh process does not know it is showing unlocked content until the
      // app says so, matching the extension's fail-closed cold start.
      self.setVisible(false)
    }

    OnDestroy {
      let center = NotificationCenter.default
      self.observers.forEach { center.removeObserver($0) }
      self.observers.removeAll()
    }
  }

  // MARK: - Biometric App Lock state

  /**
   Mirrors the app lock's switch and background interval into the shared app
   group so the extension can withhold the mirror without JavaScript running.
   */
  private func setLock(enabled: Bool, intervalMs: Double) {
    guard let defaults = Self.sharedDefaults else {
      return
    }
    let previousEnabled = defaults.bool(forKey: Self.lockEnabledKey)
    let previousInterval = defaults.object(forKey: Self.lockIntervalKey) as? Double
    let interval = intervalMs / 1000
    defaults.set(enabled, forKey: Self.lockEnabledKey)
    defaults.set(interval, forKey: Self.lockIntervalKey)
    if !enabled {
      defaults.removeObject(forKey: Self.lockBackgroundedAtKey)
    }
    if previousEnabled != enabled || previousInterval != interval {
      notifyArtifactsChanged()
    }
  }

  /**
   Records whether this launch is showing unlocked content. The persisted value
   starts closed on each process, and a true visibility clears any background
   window because the app is back in use.
   */
  private func setVisible(_ visible: Bool) {
    guard let defaults = Self.sharedDefaults else {
      return
    }
    let previous = defaults.object(forKey: Self.lockVisibleKey) as? Bool
    defaults.set(visible, forKey: Self.lockVisibleKey)
    if visible {
      defaults.removeObject(forKey: Self.lockBackgroundedAtKey)
    }
    if previous != visible {
      notifyArtifactsChanged()
    }
  }

  /** Starts following the app lifecycle once this module is created. */
  private func installLifecycleObservers() {
    guard observers.isEmpty else {
      return
    }
    #if canImport(UIKit)
    let center = NotificationCenter.default
    observers = [
      center.addObserver(
        forName: UIApplication.didEnterBackgroundNotification,
        object: nil,
        queue: nil
      ) { [weak self] _ in
        self?.recordBackgroundedAt()
      },
      center.addObserver(
        forName: UIApplication.didBecomeActiveNotification,
        object: nil,
        queue: nil
      ) { [weak self] _ in
        self?.handleDidBecomeActive()
      },
      center.addObserver(
        forName: UIApplication.willTerminateNotification,
        object: nil,
        queue: nil
      ) { [weak self] _ in
        self?.setVisible(false)
      },
    ]
    #endif
  }

  /** Writes the instant the app left the foreground while the lock is on. */
  private func recordBackgroundedAt(now: Date = Date()) {
    guard let defaults = Self.sharedDefaults,
      defaults.bool(forKey: Self.lockEnabledKey)
    else {
      return
    }
    defaults.set(now.timeIntervalSince1970, forKey: Self.lockBackgroundedAtKey)
  }

  /**
   Reconciles foreground return: an unexpired window clears its timestamp so
   staying in the foreground does not later expire; an expired or backwards
   window closes visibility until the app confirms it is unlocked.
   */
  private func handleDidBecomeActive(now: Date = Date()) {
    guard let defaults = Self.sharedDefaults else {
      return
    }
    guard defaults.bool(forKey: Self.lockEnabledKey) else {
      if defaults.object(forKey: Self.lockBackgroundedAtKey) != nil {
        defaults.removeObject(forKey: Self.lockBackgroundedAtKey)
        notifyArtifactsChanged()
      }
      return
    }
    guard let backgroundedAt = defaults.object(forKey: Self.lockBackgroundedAtKey) as? Double else {
      return
    }
    let interval = defaults.object(forKey: Self.lockIntervalKey) as? Double ?? 0
    let elapsed = now.timeIntervalSince1970 - backgroundedAt
    if elapsed >= 0 && elapsed < interval {
      defaults.removeObject(forKey: Self.lockBackgroundedAtKey)
      notifyArtifactsChanged()
    } else if defaults.bool(forKey: Self.lockVisibleKey) {
      defaults.set(false, forKey: Self.lockVisibleKey)
      notifyArtifactsChanged()
    }
  }

  // MARK: - File Provider domain

  /**
   Registers the domain when it is not registered yet.

   Idempotent: the registered domains are read first, so a cold start, a
   sign-in and a foreground refresh all converge on the one domain instead of
   racing to add it. A domain outlives the session that registered it: sign-out
   clears the mirror instead, so the extension serves an empty location.

   The enumeration is `getDomainsWithCompletionHandler(_:)`, the name the
   FileProvider SDK declares for `+getDomainsWithCompletionHandler:`
   (`NSFileProviderManager.h`): there is no `getDomains` member, and the
   header's `NS_ASSUME_NONNULL_BEGIN` makes the domain list non-optional, so it
   is handed to `isRegistered` as read.
   */
  private func registerProviderDomain() {
    let domain = Self.fileProviderDomain
    NSFileProviderManager.getDomainsWithCompletionHandler { domains, error in
      if let error {
        NSLog(
          "[ArtifactsProvider] Could not read the File Provider domains: %@",
          error.localizedDescription
        )
        return
      }
      guard !Self.isRegistered(domain, among: domains) else {
        return
      }
      NSFileProviderManager.add(domain) { error in
        guard let error else {
          return
        }
        // Losing a race with a concurrent registration is harmless: the other
        // call registered this same domain, and the Files app reads this mirror.
        NSLog(
          "[ArtifactsProvider] Could not register the File Provider domain: %@",
          error.localizedDescription
        )
      }
    }
  }

  /**
   Tells the system the root container changed, so the Files app re-queries the
   mirror instead of showing a stale location.
   */
  private func notifyArtifactsChanged() {
    let domain = Self.fileProviderDomain
    guard let manager = NSFileProviderManager(for: domain) else {
      return
    }
    manager.signalEnumerator(for: .rootContainer) { error in
      guard let error else {
        return
      }
      NSLog(
        "[ArtifactsProvider] Could not signal the File Provider root: %@",
        error.localizedDescription
      )
    }
  }

  private static var fileProviderDomain: NSFileProviderDomain {
    let domain = NSFileProviderDomain(
      identifier: NSFileProviderDomainIdentifier(rawValue: domainIdentifier),
      displayName: domainDisplayName
    )
    // Dev-only: automatically enables the domain so the Files app can open the
    // location without the per-user enable step. The signal is the
    // Info.plist key the app config bakes for non-production profiles (the
    // same profiles that carry the testing-mode entitlement) — `#if DEBUG`
    // would not fire, because EAS builds non-production profiles with the
    // Release configuration. iOS rejects any build that sets a testing mode
    // without the entitlement, and production builds carry neither.
    if Bundle.main.object(forInfoDictionaryKey: "KiloArtifactsFileProviderTesting") != nil {
      domain.testingModes = [.alwaysEnabled]
    }
    return domain
  }

  /** Whether the domain this app owns is in a list of registered domains. */
  private static func isRegistered(
    _ domain: NSFileProviderDomain,
    among domains: [NSFileProviderDomain]
  ) -> Bool {
    domains.contains { $0.identifier.rawValue == domain.identifier.rawValue }
  }
}
