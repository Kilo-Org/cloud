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
 (`apps/mobile/targets/ArtifactsFileProvider/`) only reads the app-group mirror
 and the Biometric App Lock terms persisted here.

  The lock terms live in `ArtifactLockTerms.swift`, shared with
  `targets/ArtifactsFileProvider/ArtifactsFileProviderExtension.swift`.
  Visibility is shared through the app-group defaults because the
  extension runs in its own process; it starts hidden on every launch and is
  cleared on termination. While the app is in the foreground and visible it
  also holds an exclusive file lock in the shared app-group container, released
  as soon as the app backgrounds so suspension never keeps it, so a foreground
  process that ends without a termination callback still reads as hidden.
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
  private static let appGroupIdentifier = Bundle.main.object(
    forInfoDictionaryKey: "KiloAppGroupIdentifier"
  ) as? String

  private let stateLock = NSLock()
  private var foreground = true
  private var observers: [NSObjectProtocol] = []
  /** Open descriptor holding the shared visibility lock, or -1 when none. */
  private var visibleLockDescriptor: Int32 = -1

  private static var sharedDefaults: UserDefaults? {
    guard let appGroupIdentifier else { return nil }
    return UserDefaults(suiteName: appGroupIdentifier)
  }

  private static var visibleLockURL: URL? {
    guard let appGroupIdentifier else { return nil }
    return FileManager.default.containerURL(
      forSecurityApplicationGroupIdentifier: appGroupIdentifier
    )?.appendingPathComponent(ArtifactLockTerms.visibleLockFileName, isDirectory: false)
  }

  /**
   Takes the exclusive descriptor the extension probes while the app is in the
   foreground and showing unlocked content.
   */
  private func holdVisibleLockLocked() {
    guard visibleLockDescriptor < 0, let url = Self.visibleLockURL else {
      return
    }
    let descriptor = open(url.path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
    guard descriptor >= 0 else {
      return
    }
    // The extension probes with a short shared lock; retry briefly so a
    // concurrent probe cannot leave the foreground state unpublishable.
    for _ in 0..<5 {
      if flock(descriptor, LOCK_EX | LOCK_NB) == 0 {
        visibleLockDescriptor = descriptor
        return
      }
      if errno != EWOULDBLOCK {
        break
      }
      usleep(2_000)
    }
    close(descriptor)
  }

  private func releaseVisibleLockLocked() {
    guard visibleLockDescriptor >= 0 else {
      return
    }
    _ = flock(visibleLockDescriptor, LOCK_UN)
    close(visibleLockDescriptor)
    visibleLockDescriptor = -1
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

    Function("setArtifactsProviderLock") { (enabled: Bool, intervalMs: Double) in
      self.setLock(enabled: enabled, intervalMs: intervalMs)
    }

    Function("setArtifactsProviderVisible") { (visible: Bool) in
      self.setVisible(visible)
    }

    Function("setArtifactsProviderFenced") { (fenced: Bool) in
      self.setFenced(fenced)
    }

    Function("isArtifactsProviderFenced") {
      self.isFenced()
    }

    OnCreate {
      self.stateLock.lock()
      self.foreground = true
      self.writeVisibleLocked(false)
      self.releaseVisibleLockLocked()
      self.stateLock.unlock()
      let center = NotificationCenter.default
      self.observers = [
        center.addObserver(
          forName: UIApplication.didEnterBackgroundNotification,
          object: nil,
          queue: .main
        ) { [weak self] _ in self?.recordBackgrounded() },
        center.addObserver(
          forName: UIApplication.didBecomeActiveNotification,
          object: nil,
          queue: .main
        ) { [weak self] _ in self?.onForeground() },
        center.addObserver(
          forName: UIApplication.willTerminateNotification,
          object: nil,
          queue: .main
        ) { [weak self] _ in self?.resetVisible() },
      ]
    }

    OnDestroy {
      self.observers.forEach { NotificationCenter.default.removeObserver($0) }
      self.observers.removeAll()
      self.resetVisible()
    }
  }

  // MARK: - Biometric App Lock terms

  /**
   Persists the lock's switch, background interval and the running background
   window started while the app is away, then has the Files app re-query the
   root. An expired window is never cleared here: only visibility or foreground
   return decides whether the mirror opens.
   */
  private func setLock(enabled: Bool, intervalMs: Double) {
    let normalized = ArtifactLockTerms.normalizedIntervalMs(intervalMs)
    stateLock.lock()
    if let defaults = Self.sharedDefaults {
      defaults.set(enabled, forKey: ArtifactLockTerms.lockEnabledKey)
      defaults.set(normalized, forKey: ArtifactLockTerms.lockIntervalMsKey)
      if !enabled {
        ArtifactLockTerms.clearBackgroundedWindow(in: defaults)
      } else if !foreground
        && !ArtifactLockTerms.hasBackgroundedWindow(in: defaults)
      {
        // The app left the foreground while the lock was off or unsettled.
        // Enabling it now still closes the window once the interval passes.
        ArtifactLockTerms.recordBackgroundedWindow(in: defaults)
      }
    }
    stateLock.unlock()
    notifyArtifactsChanged()
  }

  /**
   Persists whether this launch is showing unlocked content. A foreground
   `true` closes a leftover background window; a late update after the app
   backgrounded must not erase the running window.
   */
  private func setVisible(_ visible: Bool) {
    stateLock.lock()
    // Only a foreground process holds the lock: a backgrounded app must not
    // keep a shared-container lock across suspension.
    if visible && foreground {
      holdVisibleLockLocked()
    }
    if let defaults = Self.sharedDefaults {
      defaults.set(visible, forKey: ArtifactLockTerms.visibleKey)
      if visible && foreground
        && ArtifactLockTerms.hasBackgroundedWindow(in: defaults)
      {
        ArtifactLockTerms.clearBackgroundedWindow(in: defaults)
      }
    }
    if !visible {
      releaseVisibleLockLocked()
    }
    stateLock.unlock()
    notifyArtifactsChanged()
  }

  private func writeVisibleLocked(_ visible: Bool) {
    Self.sharedDefaults?.set(visible, forKey: ArtifactLockTerms.visibleKey)
  }

  /**
   Persists the clear fence that withholds the mirror after a failed mirror
   clear, independent of the App Lock switch or visibility. Signals the root
   only when the persisted value changes so an unchanged fence does not churn
   the Files app.
   */
  private func setFenced(_ fenced: Bool) {
    stateLock.lock()
    let previous = Self.sharedDefaults?.bool(forKey: ArtifactLockTerms.clearFencedKey) ?? false
    Self.sharedDefaults?.set(fenced, forKey: ArtifactLockTerms.clearFencedKey)
    stateLock.unlock()
    if previous != fenced {
      notifyArtifactsChanged()
    }
  }

  private func isFenced() -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return Self.sharedDefaults?.bool(forKey: ArtifactLockTerms.clearFencedKey) ?? false
  }

  /** Fresh processes and terminated apps never start serving unlocked content. */
  private func resetVisible() {
    stateLock.lock()
    writeVisibleLocked(false)
    releaseVisibleLockLocked()
    stateLock.unlock()
  }

  private func recordBackgrounded() {
    stateLock.lock()
    foreground = false
    if let defaults = Self.sharedDefaults,
      !ArtifactLockTerms.hasBackgroundedWindow(in: defaults)
    {
      ArtifactLockTerms.recordBackgroundedWindow(in: defaults)
    }
    // The background window now governs the mirror; release the foreground
    // lock before the system suspends the process.
    releaseVisibleLockLocked()
    stateLock.unlock()
  }

  /**
   Marks the foreground return without reopening an expired lock window: a
   window that has already expired stays until the app reports unlocked
   visibility, while an unexpired or disabled window closes.
   */
  private func onForeground() {
    stateLock.lock()
    foreground = true
    if let defaults = Self.sharedDefaults,
      ArtifactLockTerms.hasBackgroundedWindow(in: defaults)
    {
      let enabled =
        defaults.object(forKey: ArtifactLockTerms.lockEnabledKey) != nil
        && defaults.bool(forKey: ArtifactLockTerms.lockEnabledKey)
      let intervalMs = defaults.double(forKey: ArtifactLockTerms.lockIntervalMsKey)
      let backgroundedAtMs =
        (
          defaults.object(forKey: ArtifactLockTerms.backgroundedAtMsKey) as? NSNumber
        )?.doubleValue ?? .nan
      let backgroundedAtMonotonicMs = (
        defaults.object(forKey: ArtifactLockTerms.backgroundedAtMonotonicMsKey) as? NSNumber
      )?.doubleValue
      let backgroundedBootId = defaults.string(forKey: ArtifactLockTerms.backgroundedBootIdKey)
      if !enabled
        || !ArtifactLockTerms.isGracePeriodExpired(
          now: Date(),
          backgroundedAtMs: backgroundedAtMs,
          backgroundedAtMonotonicMs: backgroundedAtMonotonicMs,
          intervalMs: intervalMs,
          backgroundedBootId: backgroundedBootId
        )
      {
        // The foreground lock was released when the app backgrounded; take it
        // again before clearing the window so foreground visibility stays
        // observable.
        if defaults.bool(forKey: ArtifactLockTerms.visibleKey) {
          holdVisibleLockLocked()
        }
        ArtifactLockTerms.clearBackgroundedWindow(in: defaults)
      } else {
        // Keep the expired window and close visibility so returning to the
        // foreground cannot reopen the mirror without an unlock.
        defaults.set(false, forKey: ArtifactLockTerms.visibleKey)
        releaseVisibleLockLocked()
      }
    } else if let defaults = Self.sharedDefaults,
      defaults.bool(forKey: ArtifactLockTerms.visibleKey)
    {
      holdVisibleLockLocked()
    }
    stateLock.unlock()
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
