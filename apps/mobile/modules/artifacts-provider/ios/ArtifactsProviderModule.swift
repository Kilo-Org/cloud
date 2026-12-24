import ExpoModulesCore
import FileProvider
import UIKit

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

  /** Shared app group whose defaults carry Biometric App Lock's state. */
  private static let appGroupIdentifier = "group.com.kilocode.kiloapp"

  /**
   The exact keys `ArtifactsFileProviderExtension.swift` reads from the app
   group defaults. Both processes must spell every key the same.
   */
  private static let lockEnabledKey = "artifacts-provider-lock-enabled"
  private static let lockIntervalKey = "artifacts-provider-lock-interval"
  private static let lockUnlockedKey = "artifacts-provider-lock-unlocked"
  private static let backgroundedAtKey = "artifacts-provider-backgrounded-at"

  /** Serializes this process's mutations of the shared lock state. */
  private static let lockQueue = DispatchQueue(label: "artifacts-provider-lock")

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

    // The app lock's switch and background interval, shared with the extension
    // through the app group defaults. JavaScript counts milliseconds; the
    // extension reads seconds.
    Function("setArtifactsProviderLock") { (enabled: Bool, intervalMs: Double) in
      self.setProviderLock(enabled: enabled, intervalMs: intervalMs)
    }

    // Whether this launch is showing unlocked content. Every status other than
    // `unlocked`, including `preference-loading`, writes false so a cold start
    // hides the mirror until the person passes the lock.
    Function("setArtifactsProviderVisible") { (visible: Bool) in
      self.setProviderVisible(visible)
    }
  }

  // MARK: - Biometric App Lock state

  /** Writes the lock's switch and interval and starts lifecycle tracking. */
  private func setProviderLock(enabled: Bool, intervalMs: Double) {
    Self.lockQueue.sync {
      guard let defaults = UserDefaults(suiteName: Self.appGroupIdentifier) else {
        return
      }
      defaults.set(enabled, forKey: Self.lockEnabledKey)
      defaults.set(intervalMs / 1000, forKey: Self.lockIntervalKey)
      if !enabled {
        defaults.removeObject(forKey: Self.backgroundedAtKey)
      }
    }
    _ = Self.observeApplicationLifecycle
    Self.notifyProviderRootChanged()
  }

  /**
   Records whether this launch is visibly unlocked. While unlocked the app is
   in use, so any running background window ends with it.
   */
  private func setProviderVisible(_ visible: Bool) {
    var changed = false
    Self.lockQueue.sync {
      guard let defaults = UserDefaults(suiteName: Self.appGroupIdentifier) else {
        return
      }
      changed = defaults.bool(forKey: Self.lockUnlockedKey) != visible
      defaults.set(visible, forKey: Self.lockUnlockedKey)
      if visible {
        defaults.removeObject(forKey: Self.backgroundedAtKey)
      }
    }
    _ = Self.observeApplicationLifecycle
    if changed {
      Self.notifyProviderRootChanged()
    }
  }

  /** Records the instant the app left the foreground while the lock is on. */
  private static func recordBackgroundedAt() {
    lockQueue.sync {
      guard let defaults = UserDefaults(suiteName: appGroupIdentifier),
        defaults.bool(forKey: lockEnabledKey)
      else {
        return
      }
      defaults.set(Date().timeIntervalSince1970, forKey: backgroundedAtKey)
    }
  }

  /**
   On return to the foreground, lock before clearing the background stamp when
   the interval has already elapsed (or the clock moved backwards). Doing both
   inside one queued mutation closes the window before JavaScript can observe
   the status and push the locked visibility itself.
   */
  private static func handleBecameActive() {
    var lockedNow = false
    lockQueue.sync {
      guard let defaults = UserDefaults(suiteName: appGroupIdentifier) else {
        return
      }
      defer { defaults.removeObject(forKey: backgroundedAtKey) }
      guard defaults.bool(forKey: lockEnabledKey),
        let backgroundedAt = defaults.object(forKey: backgroundedAtKey) as? Double
      else {
        return
      }
      let interval = defaults.object(forKey: lockIntervalKey) as? Double ?? 0
      let elapsed = Date().timeIntervalSince1970 - backgroundedAt
      if elapsed < 0 || elapsed >= interval {
        defaults.set(false, forKey: lockUnlockedKey)
        lockedNow = true
      }
    }
    if lockedNow {
      notifyProviderRootChanged()
    }
  }

  /** A terminated app is never visibly unlocked on the next launch. */
  private static func lockForTermination() {
    lockQueue.sync {
      guard let defaults = UserDefaults(suiteName: appGroupIdentifier) else {
        return
      }
      defaults.set(false, forKey: lockUnlockedKey)
      defaults.removeObject(forKey: backgroundedAtKey)
    }
    notifyProviderRootChanged()
  }

  /**
   Follows the three edges that bound the background window, registered once on
   the first lock update. The observers are never removed: the module outlives
   every caller, and UIKit posts these notifications on the main thread.
   */
  private static let observeApplicationLifecycle: Void = {
    let center = NotificationCenter.default
    center.addObserver(
      forName: UIApplication.didEnterBackgroundNotification,
      object: nil,
      queue: nil
    ) { _ in
      ArtifactsProviderModule.recordBackgroundedAt()
    }
    center.addObserver(
      forName: UIApplication.didBecomeActiveNotification,
      object: nil,
      queue: nil
    ) { _ in
      ArtifactsProviderModule.handleBecameActive()
    }
    center.addObserver(
      forName: UIApplication.willTerminateNotification,
      object: nil,
      queue: nil
    ) { _ in
      ArtifactsProviderModule.lockForTermination()
    }
  }()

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
    Self.notifyProviderRootChanged()
  }

  /** Tells the extension the root changed, including lock visibility edges. */
  private static func notifyProviderRootChanged() {
    let domain = fileProviderDomain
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
