import ExpoModulesCore
import FileProvider
import Darwin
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

  /**
   The file this process holds an exclusive file lock on while it is in the
   foreground. The extension asks whether that lock is held when no background
   window is recorded, so a visibility value left by a previous foreground
   launch cannot answer for a process that is gone. The lock is released when
   the app moves to the background, so a suspended process never keeps it.
   */
  private static let hostSessionLockFileName = "artifacts-provider-host-session.lock"

  /** Serializes lock-key mutations and the host session descriptor. */
  private let stateLock = NSLock()
  private var hostSessionDescriptor: Int32?
  /** Whether the app is in the background, not merely transiently inactive. */
  private var isAppBackgrounded = false
  /**
   Advanced by every lifecycle observation, so a startup snapshot taken before
   a newer transition cannot overwrite that transition's state.
   */
  private var lifecycleRevision: UInt64 = 0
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
      // A fresh process does not know it is showing unlocked content until the
      // app says so, matching the extension's cold start.
      self.installLifecycleObservers()
      self.startHostSession()
      self.syncApplicationState()
    }

    OnDestroy {
      let center = NotificationCenter.default
      self.observers.forEach { center.removeObserver($0) }
      self.observers.removeAll()
      self.endHostSession()
    }
  }

  // MARK: - Biometric App Lock state

  /**
   Starts this launch's lock state: clears visibility from any previous process
   and takes the foreground file lock the extension probes for liveness while
   no background window is open. Visibility is written first so an extension
   that observes the new lock never sees the old process's value as unlocked.
   */
  private func startHostSession() {
    let revision = lifecycleSnapshot()
    let backgrounded = Self.applicationIsBackgrounded()
    let now = Date()
    stateLock.lock()
    let snapshotIsCurrent = lifecycleRevision == revision
    if snapshotIsCurrent {
      isAppBackgrounded = backgrounded
    }
    var changed = false
    if let defaults = Self.sharedDefaults {
      let previous = defaults.object(forKey: Self.lockVisibleKey) as? Bool
      defaults.set(false, forKey: Self.lockVisibleKey)
      changed = previous != false
      if isAppBackgrounded {
        ensureBackgroundedAt(defaults: defaults, now: now)
      } else if snapshotIsCurrent {
        defaults.removeObject(forKey: Self.lockBackgroundedAtKey)
      }
    }
    if isAppBackgrounded {
      releaseHostSessionLock()
    } else {
      acquireHostSessionLock()
    }
    stateLock.unlock()
    if changed {
      notifyArtifactsChanged()
    }
  }

  /** Clears this launch's visibility and releases the host session lock. */
  private func endHostSession() {
    stateLock.lock()
    let changed = applyVisibility(false)
    releaseHostSessionLock()
    stateLock.unlock()
    if changed {
      notifyArtifactsChanged()
    }
  }

  /**
   Reconciles either transition that landed while the module was starting. The
   revision captured before the snapshot query makes a stale observation a
   no-op when a newer lifecycle notification has already been applied.
   */
  private func syncApplicationState() {
    let revision = lifecycleSnapshot()
    let backgrounded = Self.applicationIsBackgrounded()
    if backgrounded {
      recordBackgroundedAt(expectedRevision: revision)
    } else {
      handleDidBecomeActive(expectedRevision: revision)
    }
  }

  /** Caller does not hold `stateLock`. */
  private func lifecycleSnapshot() -> UInt64 {
    stateLock.lock()
    let revision = lifecycleRevision
    stateLock.unlock()
    return revision
  }

  private static func applicationIsBackgrounded() -> Bool {
    #if canImport(UIKit)
    if Thread.isMainThread {
      return UIApplication.shared.applicationState == .background
    }
    return DispatchQueue.main.sync {
      UIApplication.shared.applicationState == .background
    }
    #else
    return true
    #endif
  }

  private func acquireHostSessionLock() {
    guard hostSessionDescriptor == nil,
      let container = FileManager.default.containerURL(
        forSecurityApplicationGroupIdentifier: Self.appGroupIdentifier
      )
    else {
      return
    }
    let url = container.appendingPathComponent(Self.hostSessionLockFileName, isDirectory: false)
    let descriptor = open(url.path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
    guard descriptor >= 0 else {
      return
    }
    // An extension probe takes a brief shared lock on this file, so retry a
    // few times instead of leaving a foreground launch without its lock.
    var acquired = false
    for _ in 0..<20 {
      if flock(descriptor, LOCK_EX | LOCK_NB) == 0 {
        acquired = true
        break
      }
      let error = errno
      if error != EWOULDBLOCK && error != EINTR {
        break
      }
      usleep(1000)
    }
    guard acquired else {
      close(descriptor)
      return
    }
    hostSessionDescriptor = descriptor
  }

  private func releaseHostSessionLock() {
    guard let descriptor = hostSessionDescriptor else {
      return
    }
    hostSessionDescriptor = nil
    _ = flock(descriptor, LOCK_UN)
    close(descriptor)
  }

  /**
   Mirrors the app lock's switch and background interval into the shared app
   group so the extension can withhold the mirror without JavaScript running.
   */
  private func setLock(enabled: Bool, intervalMs: Double) {
    stateLock.lock()
    let changed = applyLock(enabled: enabled, intervalMs: intervalMs, now: Date())
    stateLock.unlock()
    if changed {
      notifyArtifactsChanged()
    }
  }

  /** Caller holds `stateLock`. */
  private func applyLock(enabled: Bool, intervalMs: Double, now: Date) -> Bool {
    guard let defaults = Self.sharedDefaults else {
      return false
    }
    let previousEnabled = defaults.bool(forKey: Self.lockEnabledKey)
    let previousInterval = defaults.object(forKey: Self.lockIntervalKey) as? Double
    let interval = intervalMs / 1000
    defaults.set(enabled, forKey: Self.lockEnabledKey)
    defaults.set(interval, forKey: Self.lockIntervalKey)
    if !enabled {
      defaults.removeObject(forKey: Self.lockBackgroundedAtKey)
    } else if isAppBackgrounded {
      ensureBackgroundedAt(defaults: defaults, now: now)
    }
    return previousEnabled != enabled || previousInterval != interval
  }

  /**
   Records whether this launch is showing unlocked content. The persisted value
   starts closed on each process; a true visibility clears any background window
   only while the app is active, because clearing it while away would serve the
   mirror past the interval.
   */
  private func setVisible(_ visible: Bool) {
    stateLock.lock()
    let changed = applyVisibility(visible, now: Date())
    stateLock.unlock()
    if changed {
      notifyArtifactsChanged()
    }
  }

  /** Caller holds `stateLock`. */
  private func applyVisibility(_ visible: Bool, now: Date = Date()) -> Bool {
    guard let defaults = Self.sharedDefaults else {
      return false
    }
    let previous = defaults.object(forKey: Self.lockVisibleKey) as? Bool
    defaults.set(visible, forKey: Self.lockVisibleKey)
    if visible {
      if isAppBackgrounded {
        ensureBackgroundedAt(defaults: defaults, now: now)
      } else {
        defaults.removeObject(forKey: Self.lockBackgroundedAtKey)
        // A foreground launch whose startup acquisition missed the brief retry
        // window takes the session lock here instead of leaving the extension
        // without a live session for the rest of this foreground run.
        acquireHostSessionLock()
      }
    } else if isAppBackgrounded {
      ensureBackgroundedAt(defaults: defaults, now: now)
    }
    return previous != visible
  }

  /**
   Starts or keeps the background window while the lock is on and the app is
   not active. Caller holds `stateLock`.
   */
  private func ensureBackgroundedAt(defaults: UserDefaults, now: Date) {
    guard defaults.bool(forKey: Self.lockEnabledKey),
      defaults.object(forKey: Self.lockBackgroundedAtKey) == nil
    else {
      return
    }
    defaults.set(now.timeIntervalSince1970, forKey: Self.lockBackgroundedAtKey)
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
        self?.handleWillTerminate()
      },
    ]
    #endif
  }

  /**
   Writes the instant the app left the foreground while the lock is on, then
   releases the foreground file lock so suspension never holds it.
   */
  private func recordBackgroundedAt(now: Date = Date(), expectedRevision: UInt64? = nil) {
    stateLock.lock()
    if let expectedRevision, lifecycleRevision != expectedRevision {
      stateLock.unlock()
      return
    }
    lifecycleRevision &+= 1
    isAppBackgrounded = true
    if let defaults = Self.sharedDefaults,
      defaults.bool(forKey: Self.lockEnabledKey)
    {
      defaults.set(now.timeIntervalSince1970, forKey: Self.lockBackgroundedAtKey)
    }
    releaseHostSessionLock()
    stateLock.unlock()
  }

  /**
   Reconciles foreground return: an unexpired window clears its timestamp so
   staying in the foreground does not later expire; an expired or backwards
   window closes visibility until the app confirms it is unlocked.
   */
  private func handleDidBecomeActive(now: Date = Date(), expectedRevision: UInt64? = nil) {
    stateLock.lock()
    if let expectedRevision, lifecycleRevision != expectedRevision {
      stateLock.unlock()
      return
    }
    lifecycleRevision &+= 1
    isAppBackgrounded = false
    acquireHostSessionLock()
    var changed = false
    if let defaults = Self.sharedDefaults {
      if !defaults.bool(forKey: Self.lockEnabledKey) {
        if defaults.object(forKey: Self.lockBackgroundedAtKey) != nil {
          defaults.removeObject(forKey: Self.lockBackgroundedAtKey)
          changed = true
        }
      } else if let backgroundedAt = defaults.object(forKey: Self.lockBackgroundedAtKey) as? Double {
        let interval = defaults.object(forKey: Self.lockIntervalKey) as? Double ?? 0
        let elapsed = now.timeIntervalSince1970 - backgroundedAt
        if elapsed >= 0 && elapsed < interval {
          defaults.removeObject(forKey: Self.lockBackgroundedAtKey)
          changed = true
        } else if defaults.bool(forKey: Self.lockVisibleKey) {
          defaults.set(false, forKey: Self.lockVisibleKey)
          changed = true
        }
      }
    }
    stateLock.unlock()
    if changed {
      notifyArtifactsChanged()
    }
  }

  /** Closes visibility before the process's host session lock is released. */
  private func handleWillTerminate() {
    stateLock.lock()
    lifecycleRevision &+= 1
    isAppBackgrounded = true
    let changed = applyVisibility(false)
    releaseHostSessionLock()
    stateLock.unlock()
    if changed {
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
