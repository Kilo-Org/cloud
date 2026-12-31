import Foundation

/**
 Biometric App Lock terms shared by the app process and the File Provider
 extension.

 The app process (`ArtifactsProviderModule.swift`) persists these keys into the
 shared app group defaults and holds the foreground visibility lock; the
 extension only reads them. Both targets compile this one Foundation-only
 contract, so the key names, interval normalization, grace window and
 fail-closed withholding decision cannot drift apart.
 */
enum ArtifactLockContract {
  static let lockEnabledKey = "artifactsLockEnabled"
  static let lockIntervalMsKey = "artifactsLockIntervalMs"
  static let backgroundedAtMsKey = "artifactsBackgroundedAtMs"
  static let visibleKey = "artifactsVisible"
  static let visibleLockFileName = "artifacts-provider-visible.lock"

  static func nowMs(_ now: Date = Date()) -> Double {
    now.timeIntervalSince1970 * 1000
  }

  static func normalizedIntervalMs(_ intervalMs: Double) -> Double {
    max(0, intervalMs)
  }

  /**
   A background window is non-negative elapsed time strictly below the
   normalized lock interval; a negative elapsed time or a zero interval fails
   closed.
   */
  static func isWithinGraceWindow(
    now: Date,
    backgroundedAtMs: Double,
    intervalMs: Double
  ) -> Bool {
    let elapsed = nowMs(now) - backgroundedAtMs
    let normalized = normalizedIntervalMs(intervalMs)
    return elapsed >= 0 && elapsed < normalized
  }

  /**
   Whether the mirror must be withheld from the Files app.

   Fails closed: an unavailable suite, an app lock switch the app has not yet
   written, or an unheld foreground visibility lock withholds the mirror. A
   disabled lock exposes it; an enabled lock requires visibility and either a
   still-running background grace window or, absent a background window, the
   app process's foreground visibility lock.
   */
  static func isWithheld(
    appGroupIdentifier: String?,
    now: Date = Date(),
    defaults: (String) -> UserDefaults? = { UserDefaults(suiteName: $0) },
    isVisibleLockHeld: (String) -> Bool
  ) -> Bool {
    guard let appGroupIdentifier,
      let sharedDefaults = defaults(appGroupIdentifier)
    else {
      return true
    }
    // An absent switch is unsettled, not disabled: withhold until the app has
    // pushed its settled terms.
    guard sharedDefaults.object(forKey: lockEnabledKey) != nil else {
      return true
    }
    guard sharedDefaults.bool(forKey: lockEnabledKey) else {
      return false
    }
    guard sharedDefaults.bool(forKey: visibleKey) else {
      return true
    }
    // A background window is bounded by the configured grace period after the
    // app leaves the foreground.
    if sharedDefaults.object(forKey: backgroundedAtMsKey) != nil {
      return !isWithinGraceWindow(
        now: now,
        backgroundedAtMs: sharedDefaults.double(forKey: backgroundedAtMsKey),
        intervalMs: sharedDefaults.double(forKey: lockIntervalMsKey)
      )
    }
    // Without a background window, visibility only holds while the app process
    // is in the foreground. The lock probe detects a live holder without
    // relying on a termination hook having run.
    return !isVisibleLockHeld(appGroupIdentifier)
  }
}
