import Darwin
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
  private static let lockOwnerKey = "artifacts-provider-lock-owner"

  /**
   The shared app-group file this process holds exclusively locked while it is
   in the foreground. The lock is released before the app can be suspended, so
   a suspended process never keeps a file lock across the shared container; the
   system still releases it if this process exits without running its
   termination path.
   */
  private static let ownerLockFileName = "artifacts-provider-owner.lock"

  /** Serializes this process's mutations of the shared lock state. */
  private static let lockQueue = DispatchQueue(label: "artifacts-provider-lock")

  /** The exclusive lock descriptor, held only while the app is in the foreground. */
  private static var ownerLockFD: Int32 = -1

  /** The launch token written to the shared owner file for this foreground term. */
  private static var ownerLockToken: String?

  /** Tracks whether lifecycle notifications have moved the app to the background. */
  private static var isInBackground = false

  /**
   Takes the owner lock for a foreground term and writes a fresh token to the
   owner file. Any visibility persisted by a previous process is invalidated
   before the token or the lock can advertise the new term as live.
   */
  private static func acquireOwnerLock(_ defaults: UserDefaults) -> Bool {
    if ownerLockFD >= 0 {
      return true
    }
    defaults.set(false, forKey: lockUnlockedKey)
    defaults.removeObject(forKey: backgroundedAtKey)
    defaults.removeObject(forKey: lockOwnerKey)
    guard
      let container = FileManager.default.containerURL(
        forSecurityApplicationGroupIdentifier: appGroupIdentifier
      )
    else {
      return false
    }
    let url = container.appendingPathComponent(ownerLockFileName, isDirectory: false)
    let fd = open(url.path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
    guard fd >= 0 else {
      return false
    }
    guard ftruncate(fd, 0) == 0, lseek(fd, 0, SEEK_SET) >= 0 else {
      close(fd)
      return false
    }
    let token = UUID().uuidString
    let bytes = Array(token.utf8)
    var offset = 0
    while offset < bytes.count {
      let count = bytes.withUnsafeBufferPointer { buffer -> Int in
        guard let base = buffer.baseAddress else {
          return -1
        }
        return write(fd, UnsafeRawPointer(base.advanced(by: offset)), bytes.count - offset)
      }
      if count < 0 {
        if errno == EINTR {
          continue
        }
        close(fd)
        return false
      }
      if count == 0 {
        close(fd)
        return false
      }
      offset += count
    }
    while flock(fd, LOCK_EX) != 0 {
      if errno == EINTR {
        continue
      }
      close(fd)
      return false
    }
    ownerLockFD = fd
    ownerLockToken = token
    return true
  }

  /** Releases the foreground lock descriptor; its token stays in the shared file. */
  private static func releaseOwnerLock() {
    guard ownerLockFD >= 0 else {
      return
    }
    close(ownerLockFD)
    ownerLockFD = -1
    ownerLockToken = nil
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
      let wasVisible = defaults.bool(forKey: Self.lockUnlockedKey)
      let hadBackgroundWindow = defaults.object(forKey: Self.backgroundedAtKey) != nil
      if visible {
        if !Self.isInBackground && !Self.acquireOwnerLock(defaults) {
          defaults.set(false, forKey: Self.lockUnlockedKey)
          defaults.removeObject(forKey: Self.lockOwnerKey)
          changed = wasVisible
          return
        }
        if let token = Self.ownerLockToken {
          defaults.set(token, forKey: Self.lockOwnerKey)
        }
        defaults.set(true, forKey: Self.lockUnlockedKey)
        defaults.removeObject(forKey: Self.backgroundedAtKey)
        changed = !wasVisible || hadBackgroundWindow
      } else {
        defaults.set(false, forKey: Self.lockUnlockedKey)
        defaults.removeObject(forKey: Self.lockOwnerKey)
        Self.releaseOwnerLock()
        changed = wasVisible
      }
    }
    _ = Self.observeApplicationLifecycle
    if changed {
      Self.notifyProviderRootChanged()
    }
  }

  /**
   Records the instant the app left the foreground while the lock is on, then
   releases the foreground lock before the system can suspend the process.
   */
  private static func handleDidEnterBackground() {
    lockQueue.sync {
      isInBackground = true
      if let defaults = UserDefaults(suiteName: appGroupIdentifier),
        defaults.bool(forKey: lockEnabledKey)
      {
        defaults.set(Date().timeIntervalSince1970, forKey: backgroundedAtKey)
      }
      releaseOwnerLock()
    }
  }

  /** Marks the process foregrounded; the JavaScript owner pushes visibility. */
  private static func handleWillEnterForeground() {
    lockQueue.sync {
      isInBackground = false
    }
  }

  /** A terminated app is never visibly unlocked on the next launch. */
  private static func lockForTermination() {
    lockQueue.sync {
      isInBackground = true
      if let defaults = UserDefaults(suiteName: appGroupIdentifier) {
        defaults.set(false, forKey: lockUnlockedKey)
        defaults.removeObject(forKey: backgroundedAtKey)
        defaults.removeObject(forKey: lockOwnerKey)
      }
      releaseOwnerLock()
    }
    notifyProviderRootChanged()
  }

  /**
   Follows the lifecycle edges the module owns, registered once on the first
   lock update. The observers are never removed: the module outlives every
   caller, and UIKit posts these notifications on the main thread.

   Visibility is not decided here: the JavaScript lock owner observes the
   foreground edge too and pushes the visibility it settles on, so the two
   sides cannot disagree about whether the mirror is open.
   */
  private static let observeApplicationLifecycle: Void = {
    let center = NotificationCenter.default
    center.addObserver(
      forName: UIApplication.didEnterBackgroundNotification,
      object: nil,
      queue: nil
    ) { _ in
      ArtifactsProviderModule.handleDidEnterBackground()
    }
    center.addObserver(
      forName: UIApplication.willEnterForegroundNotification,
      object: nil,
      queue: nil
    ) { _ in
      ArtifactsProviderModule.handleWillEnterForeground()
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
