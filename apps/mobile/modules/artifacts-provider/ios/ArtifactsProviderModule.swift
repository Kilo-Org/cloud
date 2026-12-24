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

  /** App group shared with the File Provider extension. */
  private static let appGroupIdentifier = "group.com.kilocode.kiloapp"

  /** Shared keys the extension reads to decide whether the mirror is private. */
  private static let lockEnabledKey = "kilo-artifacts-provider-lock-enabled"
  private static let lockIntervalKey = "kilo-artifacts-provider-lock-interval"
  private static let lockUnlockedKey = "kilo-artifacts-provider-lock-unlocked"
  private static let lockBackgroundedAtKey = "kilo-artifacts-provider-lock-backgrounded-at"
  private static let lockBootTimeKey = "kilo-artifacts-provider-lock-boot-time"
  private static let bootTimeTolerance: TimeInterval = 5

  private let lockStateLock = NSLock()
  private var lastSignaledLocked: Bool?
  private var lifecycleObservers: [NSObjectProtocol] = []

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

    Function("setArtifactsProviderLock") { (enabled: Bool, intervalMs: Double) in
      self.setLock(enabled: enabled, intervalMs: intervalMs)
    }

    Function("setArtifactsProviderUnlocked") { (unlocked: Bool) in
      self.setUnlocked(unlocked)
    }

    OnCreate {
      self.installLifecycleObservers()
    }

    OnDestroy {
      self.lifecycleObservers.forEach { NotificationCenter.default.removeObserver($0) }
      self.lifecycleObservers.removeAll()
    }
  }

  // MARK: - Biometric App Lock state

  private func installLifecycleObservers() {
    guard lifecycleObservers.isEmpty else {
      return
    }
    lockStateLock.lock()
    lastSignaledLocked = currentLocked()
    lockStateLock.unlock()
    let center = NotificationCenter.default
    lifecycleObservers = [
      center.addObserver(
        forName: UIApplication.didEnterBackgroundNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        self?.handleDidEnterBackground()
      },
      center.addObserver(
        forName: UIApplication.didBecomeActiveNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        self?.handleDidBecomeActive()
      },
      center.addObserver(
        forName: UIApplication.willTerminateNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        self?.handleWillTerminate()
      },
    ]
  }

  private static func sharedDefaults() -> UserDefaults? {
    UserDefaults(suiteName: appGroupIdentifier)
  }

  private static func currentBootTime(now: Date = Date()) -> Double {
    now.timeIntervalSince1970 - ProcessInfo.processInfo.systemUptime
  }

  private static func isLocked(defaults: UserDefaults, now: Date = Date()) -> Bool {
    guard defaults.bool(forKey: lockEnabledKey) else {
      return false
    }
    guard defaults.bool(forKey: lockUnlockedKey) else {
      return true
    }
    guard let storedBootTime = defaults.object(forKey: lockBootTimeKey) as? Double else {
      return true
    }
    let currentBootTime = now.timeIntervalSince1970 - ProcessInfo.processInfo.systemUptime
    guard abs(currentBootTime - storedBootTime) <= bootTimeTolerance else {
      return true
    }
    if let backgroundedAt = defaults.object(forKey: lockBackgroundedAtKey) as? Double {
      let interval = defaults.object(forKey: lockIntervalKey) as? Double ?? 0
      let elapsed = now.timeIntervalSince1970 - backgroundedAt
      if elapsed < 0 || elapsed >= interval {
        return true
      }
    }
    return false
  }

  private func currentLocked() -> Bool {
    guard let defaults = Self.sharedDefaults() else {
      return true
    }
    return Self.isLocked(defaults: defaults)
  }

  private func signalLockStateIfChanged() {
    lockStateLock.lock()
    let locked = currentLocked()
    let changed = lastSignaledLocked != locked
    lastSignaledLocked = locked
    lockStateLock.unlock()
    if changed {
      notifyArtifactsChanged()
    }
  }

  private func setLock(enabled: Bool, intervalMs: Double) {
    guard let defaults = Self.sharedDefaults() else {
      return
    }
    defaults.set(enabled, forKey: Self.lockEnabledKey)
    defaults.set(intervalMs / 1000.0, forKey: Self.lockIntervalKey)
    defaults.set(Self.currentBootTime(), forKey: Self.lockBootTimeKey)
    if !enabled {
      defaults.removeObject(forKey: Self.lockBackgroundedAtKey)
    }
    signalLockStateIfChanged()
  }

  private func setUnlocked(_ unlocked: Bool) {
    guard let defaults = Self.sharedDefaults() else {
      return
    }
    defaults.set(unlocked, forKey: Self.lockUnlockedKey)
    defaults.set(Self.currentBootTime(), forKey: Self.lockBootTimeKey)
    if unlocked {
      defaults.removeObject(forKey: Self.lockBackgroundedAtKey)
    }
    signalLockStateIfChanged()
  }

  private func handleDidEnterBackground() {
    guard let defaults = Self.sharedDefaults(),
      defaults.bool(forKey: Self.lockEnabledKey)
    else {
      return
    }
    defaults.set(Date().timeIntervalSince1970, forKey: Self.lockBackgroundedAtKey)
    defaults.set(Self.currentBootTime(), forKey: Self.lockBootTimeKey)
    signalLockStateIfChanged()
  }

  private func handleDidBecomeActive() {
    guard let defaults = Self.sharedDefaults() else {
      return
    }
    guard defaults.bool(forKey: Self.lockEnabledKey) else {
      defaults.removeObject(forKey: Self.lockBackgroundedAtKey)
      signalLockStateIfChanged()
      return
    }
    if let backgroundedAt = defaults.object(forKey: Self.lockBackgroundedAtKey) as? Double {
      let interval = defaults.object(forKey: Self.lockIntervalKey) as? Double ?? 0
      let elapsed = Date().timeIntervalSince1970 - backgroundedAt
      if elapsed < 0 || elapsed >= interval {
        defaults.set(false, forKey: Self.lockUnlockedKey)
      } else {
        defaults.removeObject(forKey: Self.lockBackgroundedAtKey)
      }
    }
    signalLockStateIfChanged()
  }

  private func handleWillTerminate() {
    guard let defaults = Self.sharedDefaults() else {
      return
    }
    defaults.set(false, forKey: Self.lockUnlockedKey)
    signalLockStateIfChanged()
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
